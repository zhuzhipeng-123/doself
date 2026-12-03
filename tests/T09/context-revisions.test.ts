import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { contextRevisions } from '../../plugins/context/revisions.js';
import { createSqliteContextStore } from '../../src/adapters/storage/context.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import type { ContextAssemblyInput } from '../../src/contracts/context.js';
import { Control } from '../../src/control/index.js';

it('T09-C02 configures, diffs, restores and freezes task Context without granting model transmission', () => {
  const directory = mkdtempSync(join(tmpdir(), 'doself-context-revisions-'));
  const filename = join(directory, 'context.sqlite');
  const open = () => {
    const storage = new SqliteControlStore(filename);
    const control = new Control(storage);
    const context = contextRevisions(createSqliteContextStore(storage.db, work => storage.transaction(work)),
      id => Boolean(storage.task(id)), 'local', () => '2026-12-01T00:00:00Z');
    return { close: () => storage.close(), diagnostics: () => storage.diagnostics(), control, context };
  };
  let app = open();
  const privateModule = { id: 'first', body: 'PRIVATE_FROZEN_A old text', source: 'local-synthetic-edit', enabled: true, required: true };
  const extra = { id: 'last', body: 'optional extra', source: 'synthetic-attribution', enabled: false, required: false };
  const runtime: ContextAssemblyInput = { taskId: 'A', readGlobal: false, tokenBudget: 200,
    countTokens: text => Buffer.byteLength(text), mandatory: ['rules'], modules: [
      { id: 'rules', revision: 1, source: 'fixture', scope: { kind: 'task', taskId: 'A' }, body: 'runtime constraints' },
      { id: 'private-other', revision: 1, source: 'B-source', scope: { kind: 'task', taskId: 'B' }, body: 'OTHER_TASK_B' },
    ] };
  const start = (key: string, freezeTask?: string) => app.control.startRun({ taskId: 'worker', triggerId: 'fixture',
    principal: 'local', cause: 'local-fixture', idempotencyKey: key, hop: 0 }, run => {
    if (freezeTask) app.context.pin(freezeTask, run.id);
  }).run;

  try {
    for (const id of ['A', 'B', 'worker']) app.control.createTask(id, { title: id, timezone: 'UTC', kind: 'automation',
      modelBudget: 0, steps: [{ id: 'read', kind: 'deterministic', capability: 'fixture@1' }] });
    expect(app.context.current('A')).toEqual({ taskId: 'A', revision: 0, modules: [] });
    expect(() => app.context.current('missing')).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(() => app.context.configure('A', { expectedRevision: 0, reason: 'invalid owner',
      modules: [{ ...privateModule, scope: { kind: 'task', taskId: 'B' } }] }))
      .toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() => app.context.configure('A', { expectedRevision: 0, reason: 'duplicates', modules: [privateModule, privateModule] }))
      .toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));

    const legacy = start('legacy');
    const first = app.context.configure('A', { expectedRevision: 0, reason: 'initial policy', modules: [privateModule, extra] });
    const a = start('pinned', 'A');
    const replacement = { ...privateModule, body: 'REPLACED_A new text' };
    const second = app.context.configure('A', { expectedRevision: 1, reason: 'change policy', modules: [extra, replacement] });
    expect(app.context.history('A')).toEqual([
      { taskId: 'A', revision: 2, at: second.at, author: 'local', reason: 'change policy' },
      { taskId: 'A', revision: 1, at: first.at, author: 'local', reason: 'initial policy' },
      { taskId: 'A', revision: 0 },
    ]);
    expect(app.context.diff('A', 1, 2)).toEqual({ taskId: 'A', from: 1, to: 2, orderBefore: ['first', 'last'],
      orderAfter: ['last', 'first'], changes: [{ id: 'first', before: privateModule, after: replacement }] });
    expect(() => app.context.configure('A', { expectedRevision: 1, reason: 'stale', modules: [] }))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(() => app.context.read('B', 1)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(() => app.context.assembleForRun({ ...runtime, taskId: 'B', runId: a.id, includeConfigured: true }))
      .toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(() => app.context.assembleForRun({ ...runtime, runId: a.id, tokenBudget: 30, includeConfigured: true }))
      .toThrow(expect.objectContaining({ code: 'BUDGET_EXCEEDED' }));

    const forModel = app.context.assembleForRun({ ...runtime, runId: a.id });
    expect(forModel.body).toBe('runtime constraints');
    expect(forModel.snapshot.omitted).toContainEqual({ id: 'configured:first', revision: 1, reason: 'authorization' });
    expect(JSON.stringify(forModel)).not.toContain('PRIVATE_FROZEN_A');
    const beforeMigration = app.context.assembleForRun({ ...runtime, runId: legacy.id, includeConfigured: true });
    expect(beforeMigration.record.revision).toBe(0);
    expect(beforeMigration.body).toBe('runtime constraints');

    const assembled = app.context.assembleForRun({ ...runtime, runId: a.id, includeConfigured: true });
    expect(assembled.body).toBe(`runtime constraints\n\n${privateModule.body}`);
    expect(assembled.snapshot).toMatchObject({ transport: 'unknown', selected: [
      { id: 'rules', revision: 1, source: 'fixture' }, { id: 'configured:first', revision: 1, source: privateModule.source },
    ], omitted: [{ id: 'private-other', reason: 'scope' }, { id: 'configured:last', reason: 'disabled' }] });
    const { lease } = app.control.claim(a.id, 'fixture');
    app.control.report(lease, { kind: 'event', type: 'context.assembled', data: { ref: assembled.digest } }, () => {
      app.context.saveAssembly(assembled.record);
      app.context.saveAssembly(assembled.record);
      return {};
    });
    expect(app.context.snapshots('A', a.id)).toEqual([assembled.record]);
    expect(() => app.context.snapshots('B', a.id)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(() => app.context.saveAssembly({ ...assembled.record, revision: 2 }))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(JSON.stringify(app.context.snapshots('A', a.id))).not.toContain('PRIVATE_FROZEN_A');

    app.close();
    app = open();
    expect(app.context.current('A')).toEqual(second);
    expect(app.context.snapshots('A', a.id)).toEqual([assembled.record]);
    const restored = app.context.restore('A', { expectedRevision: 2, revision: 1, reason: 'restore initial policy' });
    expect(restored).toMatchObject({ revision: 3, restoredFrom: 1, modules: first.modules });
    expect(app.context.read('A', 2)).toEqual(second);
    expect(app.context.snapshots('A', a.id)[0]?.digest).toBe(assembled.digest);
    const afterwards = start('new', 'A');
    const next = app.context.assembleForRun({ ...runtime, runId: afterwards.id, includeConfigured: true });
    expect(next.record.revision).toBe(3);
    expect(next.body).toBe(assembled.body);
    const reset = app.context.restore('A', { expectedRevision: 3, revision: 0, reason: 'empty default' });
    expect(reset).toMatchObject({ revision: 4, restoredFrom: 0, modules: [] });
    expect(app.context.current('B')).toEqual({ taskId: 'B', revision: 0, modules: [] });
    expect(app.diagnostics()).toMatchObject({ integrity: 'ok', foreignKeyErrors: 0 });
  } finally {
    app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
