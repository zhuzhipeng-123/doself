import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Control } from '../../src/control/index.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { createSqliteStudioStore } from '../../src/adapters/storage/studio.js';
import { createStudioSessions } from '../../plugins/studio/sessions.js';

it('T05-C05 scope slice keeps a revision-bound target through refresh and follow-up', () => {
  const directory = mkdtempSync(join(tmpdir(), 'doself-studio-'));
  const file = join(directory, 'db.sqlite');
  let db = new SqliteControlStore(file);
  try {
    let control = new Control(db);
    const base = { title: '阅读收藏', kind: 'automation', timezone: 'Asia/Singapore',
      steps: [{ id: 'fetch', kind: 'deterministic', capability: 'fetch-feed@1' }], modelBudget: 0 };
    for (const id of ['reading-a', 'reading-b', 'private-draft']) control.createTask(id, base);
    const open = () => createStudioSessions(createSqliteStudioStore(db.db, work => db.transaction(work)), () =>
      ['reading-a', 'reading-b'].map(taskId => {
        const task = control.task(taskId);
        return { taskId, baseRevision: task.revision, title: base.title, enabled: task.enabled };
      }), () => '2026-11-30T00:00:00Z');
    let studio = open();
    expect(studio.targets('阅读').map(target => target.taskId)).toEqual(['reading-a', 'reading-b']);
    expect(studio.targets('private')).toEqual([]);
    expect(() => studio.create({ taskId: 'private-draft', baseRevision: 1 })).toThrow(expect.objectContaining({ code: 'DENIED' }));
    const target = { taskId: 'reading-a', baseRevision: 1 };
    const session = studio.create(target);
    studio.append(session.id, { ...target, text: '最多 5 篇', requestId: 'msg-1' });
    db.close();
    db = new SqliteControlStore(file);
    control = new Control(db);
    studio = open();
    expect(studio.session(session.id)).toMatchObject({ target, status: 'needs_model_configuration' });
    expect(studio.append(session.id, { ...target, text: '再改成 3 篇', requestId: 'msg-2' }).messages)
      .toHaveLength(2);
    expect(studio.append(session.id, { ...target, text: '再改成 3 篇', requestId: 'msg-2' }).messages)
      .toHaveLength(2);
    expect(() => studio.append(session.id, { taskId: 'reading-b', baseRevision: 1, text: '越界', requestId: 'msg-3' }))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    const next = studio.create({ taskId: 'reading-b', baseRevision: 1 });
    expect(next.id).not.toBe(session.id);
    expect(next.messages).toEqual([]);
    control.changeTask('reading-a', 1, { ...base, title: '新修订' });
    expect(() => studio.append(session.id, { ...target, text: '重新尝试', requestId: 'msg-4' }))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
