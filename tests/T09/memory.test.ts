import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { memoryRevisions } from '../../plugins/memory/revisions.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { sqliteMemoryStore } from '../../src/adapters/storage/memory.js';

it('T09-C01 protects private records and keeps correction, disable, delete and restore history after restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-memory-'));
  const dbPath = join(dir, 'test.sqlite');
  const alice = { taskId: 'A', principal: 'owner', readGlobal: true, writeGlobal: true };
  const bob = { taskId: 'B', principal: 'owner', readGlobal: true, writeGlobal: false };
  const opened = new SqliteControlStore(dbPath);
  try {
    const memory = memoryRevisions(sqliteMemoryStore(opened.db, work => opened.transaction(work)));
    const shared = memory.add(alice, { kind: 'global' }, { kind: 'explicit', body: 'Shared preference', sources: ['user-1'] });
    const a = memory.add(alice, { kind: 'task', taskId: 'A' }, { kind: 'inference', body: 'Private sentinel A', sources: ['run-A'] });
    const b = memory.add(bob, { kind: 'task', taskId: 'B' }, { kind: 'explicit', body: 'Private sentinel B', sources: ['run-B'] });
    expect(memory.search(bob).map(row => row.id)).toEqual(expect.arrayContaining([shared.id, b.id]));
    expect(memory.search(bob, 'sentinel A')).toEqual([]);
    expect(memory.search({ ...bob, readGlobal: false }).map(row => row.id)).toEqual([b.id]);
    expect(() => memory.read(bob, a.id, 1)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(() => memory.setStatus(bob, shared.id, 1, 'disabled')).toThrow(expect.objectContaining({ code: 'DENIED' }));
    const corrected = memory.correct(alice, a.id, 1, { kind: 'explicit', body: 'Corrected preference', sources: ['run-A', 'user-2'] });
    expect(corrected).toMatchObject({ revision: 2, sources: ['run-A', 'user-2'] });
    expect(() => memory.setStatus(alice, a.id, 1, 'disabled')).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(memory.setStatus(alice, a.id, 2, 'disabled').revision).toBe(3);
    expect(memory.search(alice, 'corrected')).toEqual([]);
    expect(memory.setStatus(alice, a.id, 3, 'deleted').revision).toBe(4);
    expect(memory.search(alice, 'corrected', true)[0]?.status).toBe('deleted');
    expect(memory.restore(alice, a.id, 4, 2)).toMatchObject({ revision: 5, status: 'active', restoredFrom: 2 });
    opened.close();

    const reopened = new SqliteControlStore(dbPath);
    try {
      const restored = memoryRevisions(sqliteMemoryStore(reopened.db, work => reopened.transaction(work)));
      expect(restored.read(alice, a.id, 1)).toMatchObject({ kind: 'inference', body: 'Private sentinel A', sources: ['run-A'] });
      expect(restored.read(alice, a.id)).toMatchObject({ revision: 5, body: 'Corrected preference', sources: ['run-A', 'user-2'] });
      expect(restored.search(bob, 'corrected', true)).toEqual([]);
    } finally {
      reopened.close();
    }
  } finally {
    opened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
