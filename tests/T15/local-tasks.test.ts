import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import { loadLocalTasks } from '../../src/bootstrap/local-tasks.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { Control } from '../../src/control/index.js';
import type { LocalTaskModule } from '../../src/contracts/tasks.js';

function moduleFixture(pluginId: string, capability: string, taskId: string,
                       handler: (input: unknown) => unknown): LocalTaskModule {
  return {
    plugin: {
      manifest: { id: pluginId, version: '1.0.0', apiMajor: 1, entry: 'fixture', provides: [capability],
        requires: [], grants: [], ownedResources: [] },
      activate: scope => { scope.provide(capability, handler); },
    },
    tasks: [{ id: taskId, input: { value: 1 }, spec: { title: 'Fixture task', kind: 'automation', timezone: 'UTC',
      modelBudget: 0, steps: [{ id: 'fixture', capability, kind: 'deterministic' }] } }],
  };
}

it('T15 refuses task entry points outside the manifest directory before importing them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doself-local-module-paths-'));
  const directory = join(dir, 'config');
  const config = join(directory, 'tasks.json');
  const outside = join(dir, 'outside.mjs');
  try {
    await mkdir(directory);
    await writeFile(outside, 'throw new Error("module outside config should never run");');
    await writeFile(config, JSON.stringify({ modules: ['../outside.mjs'] }));
    await expect(loadLocalTasks(config)).rejects.toMatchObject({ code: 'DENIED' });
    await writeFile(config, JSON.stringify({ modules: [outside] }));
    await expect(loadLocalTasks(config)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('T15 freezes queued capability ownership and rolls back partial task registration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doself-local-registry-'));
  const filename = join(dir, 'tasks.sqlite');
  const first = moduleFixture('fixture-a', 'fixture.old@1', 'fixture-task', () => 1);
  const changed = moduleFixture('fixture-a', 'fixture.new@1', 'fixture-task', () => 2);
  let wrongProviderCalls = 0;
  const wrong = moduleFixture('fixture-b', 'fixture.old@1', 'fixture-other', () => ++wrongProviderCalls);
  try {
    const app = await createReadingApp({ filename, localTasks: [first], lockDigest: 'fixture' });
    await app.close();
    const store = new SqliteControlStore(filename);
    const control = new Control(store);
    const queued = control.startRun({ taskId: 'fixture-task', idempotencyKey: 'old', triggerId: 'fixture-seed',
      principal: 'local', cause: 'recovery-fixture', hop: 0 }).run;
    store.close();

    const restarted = await createReadingApp({ filename, localTasks: [changed, wrong], lockDigest: 'fixture' });
    try {
      restarted.start();
      await restarted.idle();
      expect(restarted.evidence(queued.id).run).toMatchObject({ state: 'failed', revision: 1, reason: 'MISSING_DEP' });
      expect(wrongProviderCalls).toBe(0);
      const next = restarted.tasks.start('fixture-task', 'current').run;
      await restarted.idle();
      expect(restarted.evidence(next.id).events.at(-1)?.data.result).toBe(2);
    } finally {
      await restarted.close();
    }

    const innocent = moduleFixture('fixture-c', 'fixture.clean@1', 'fixture-first', value => value);
    const collision = moduleFixture('fixture-d', 'fixture.attacker@1', 'fixture-task', value => value);
    await expect(createReadingApp({ filename, localTasks: [innocent, collision], lockDigest: 'fixture' }))
      .rejects.toMatchObject({ code: 'CONFLICT' });
    const check = new SqliteControlStore(filename);
    try {
      expect(check.task('fixture-first')).toBeUndefined();
      expect(check.task('fixture-task')?.revision).toBe(2);
    } finally {
      check.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('T15 records invalid outputs and discards late results after a user cancels a run', async () => {
  const pending = Promise.withResolvers<unknown>();
  const fixture = moduleFixture('fixture-a', 'fixture.run@1', 'fixture-task', () => pending.promise);
  const bounded = moduleFixture('fixture-b', 'fixture.invalid@1', 'invalid-task', () => 'x'.repeat(65_537));
  const app = await createReadingApp({ filename: ':memory:', localTasks: [fixture, bounded], lockDigest: 'fixture' });
  try {
    const run = app.tasks.start('fixture-task', 'cancel').run;
    const active = app.evidence(run.id).run;
    expect(active.state).toBe('running');
    expect(active.deadline).toBeDefined();
    expect(app.tasks.start('fixture-task', 'cancel')).toMatchObject({ run: { id: run.id }, disposition: 'duplicate' });
    app.cancel(run.id, { requestId: 'cancel-request', expectedRevision: active.stateVersion });
    const invalid = app.tasks.start('invalid-task', 'invalid').run;
    pending.resolve({ shouldBeDiscarded: true });
    await app.idle();
    expect(app.evidence(run.id).run.state).toBe('cancelled');
    expect(app.evidence(run.id).events.map(event => event.type)).not.toContain('tool.exited');
    expect(app.evidence(invalid.id).run).toMatchObject({ state: 'failed', reason: 'INVALID_INPUT', modelCalls: 0 });
    expect(app.evidence(invalid.id).events.at(-1)?.data).toMatchObject({ stepId: 'fixture', code: 'INVALID_INPUT' });
  } finally {
    pending.resolve(null);
    await app.close();
  }
});

it('T15 rejects a step over its deadline and keeps a timed-out handler pinned until it settles', async () => {
  const pending = Promise.withResolvers<unknown>();
  const later = moduleFixture('fixture-a', 'fixture.slow@1', 'fixture-slow', () => pending.promise);
  const activate = later.plugin.activate;
  const dispose = vi.fn();
  later.plugin.activate = scope => {
    scope.own(dispose);
    return activate(scope);
  };
  let elapsed = 0;
  const synchronous = moduleFixture('fixture-b', 'fixture.sync@1', 'fixture-sync', () => {
    elapsed += 20_001;
    return 'over deadline';
  });
  const app = await createReadingApp({ filename: ':memory:', localTasks: [later, synchronous], lockDigest: 'fixture' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
  try {
    const asyncRun = app.tasks.start('fixture-slow', 'slow').run;
    const syncRun = app.tasks.start('fixture-sync', 'sync').run;
    await vi.advanceTimersByTimeAsync(20_001);
    await app.idle();
    for (const run of [asyncRun, syncRun]) {
      expect(app.evidence(run.id).run).toMatchObject({ state: 'failed', reason: 'TIMEOUT', attempt: 1 });
      expect(app.evidence(run.id).events.map(event => event.type)).not.toContain('tool.exited');
    }
    await app.close();
    expect(dispose).not.toHaveBeenCalled();
    pending.resolve('late');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(dispose).toHaveBeenCalledTimes(1);
  } finally {
    pending.resolve(null);
    clock.mockRestore();
    vi.useRealTimers();
    await app.close();
  }
});
