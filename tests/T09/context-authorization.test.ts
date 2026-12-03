import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createSqliteContextStore } from '../../src/adapters/storage/context.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import { Control } from '../../src/control/index.js';
import { contextRevisions } from '../../plugins/context/revisions.js';

it('T09 hides snapshots for a Run owned by another principal even when its task is visible', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doself-context-principal-'));
  const filename = join(dir, 'context.sqlite');
  const app = await createReadingApp({ filename, lockDigest: 'fixture' });
  const store = new SqliteControlStore(filename);
  try {
    const control = new Control(store);
    const fixtures = contextRevisions(createSqliteContextStore(store.db, work => store.transaction(work)),
      id => Boolean(store.task(id)), 'fixture');
    const { run } = control.startRun({ taskId: 'reading', triggerId: 'fixture', principal: 'unrelated', cause: 'fixture',
      idempotencyKey: 'other', hop: 0 }, created => { fixtures.pin('reading', created.id); });
    const snapshot = fixtures.assembleForRun({ runId: run.id, taskId: 'reading', modules: [], mandatory: [],
      readGlobal: false, tokenBudget: 64, countTokens: body => body.length });
    store.transaction(() => fixtures.saveAssembly(snapshot.record));
    expect(fixtures.snapshots('reading', run.id)).toHaveLength(1);
    expect(() => app.context.snapshots('reading', run.id)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
  } finally {
    store.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
