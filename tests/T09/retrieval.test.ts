import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { memoryRevisions } from '../../plugins/memory/revisions.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { sqliteMemoryStore } from '../../src/adapters/storage/memory.js';
import type { MemoryRetriever } from '../../src/contracts/memory.js';

it('T09-C01 / T15-H switches between SQLite trigram and scan on the same private revision history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-memory-retrieval-'));
  const filename = join(dir, 'memory.sqlite');
  const open = (retriever: MemoryRetriever) => {
    const control = new SqliteControlStore(filename);
    const store = sqliteMemoryStore(control.db, work => control.transaction(work), retriever);
    return { close: () => control.close(), store, memory: memoryRevisions(store) };
  };
  const a = { principal: 'owner', taskId: 'A', readGlobal: true, writeGlobal: true };
  const b = { principal: 'owner', taskId: 'B', readGlobal: true, writeGlobal: false };
  const bPrivate = { ...b, readGlobal: false };
  const claim = (body: string) => ({ kind: 'explicit', body, sources: ['fixture-ref'] });
  let scan = open('scan');
  let trigram: ReturnType<typeof open> | undefined;
  try {
    const original = scan.memory.add(a, { kind: 'task', taskId: 'A' }, claim('SecretAlpha: 汉字集合 🌌🌍镇 "OR * %"'));
    const unrelated = scan.memory.add(b, { kind: 'task', taskId: 'B' }, claim('OnlyBeta: prefix\0after\nline % \uD800tail'));
    const shared = scan.memory.add(a, { kind: 'global' }, claim('GlobalFixture: budget review'));
    scan.close();

    trigram = open('trigram');
    const runIndex = trigram.memory;
    const heads = vi.spyOn(trigram.store, 'heads');
    expect(runIndex.search(a, 'secretalpha')).toEqual([original]);
    expect(runIndex.search(b, 'SeCrEtAlPhA', true)).toEqual([]);
    expect(runIndex.search(b, 'secretalpha', true).map(row => row.sources)).toEqual([]);
    expect(runIndex.search(b, 'GLOBALFIXTURE')).toEqual([shared]);
    expect(runIndex.search(bPrivate, 'GLOBALFIXTURE')).toEqual([]);
    expect(heads).not.toHaveBeenCalled();
    expect(() => runIndex.read(b, original.id, 1)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(() => runIndex.setStatus(b, shared.id, 1, 'disabled')).toThrow(expect.objectContaining({ code: 'DENIED' }));

    scan = open('scan');
    for (const access of [a, b, bPrivate, { ...a, taskId: '' }]) {
      for (const query of ['', ' 汉字 ', '汉字集合', '🌌🌍镇', '"OR * %"', 'prefix\0after', 'after\nline', '\uD800tail', 'GLOBAL']) {
        expect(runIndex.search(access, query)).toEqual(scan.memory.search(access, query));
      }
    }
    expect(heads).toHaveBeenCalled();

    const corrected = scan.memory.correct(a, original.id, 1, claim('UpdatedAlpha private fixture'));
    expect(runIndex.search(a, 'updatedalpha')).toEqual([corrected]);
    expect(runIndex.search(a, 'secretalpha')).toEqual([]);
    const disabled = runIndex.setStatus(a, original.id, 2, 'disabled');
    expect(runIndex.search(a, 'updatedalpha')).toEqual([]);
    expect(runIndex.search(a, 'updatedalpha', true)).toEqual([disabled]);
    const removed = scan.memory.setStatus(a, original.id, 3, 'deleted');
    expect(runIndex.search(a, 'updatedalpha', true)).toEqual([removed]);
    const restored = runIndex.restore(a, original.id, 4, 1);
    expect(restored).toMatchObject({ revision: 5, restoredFrom: 1, status: 'active' });
    expect(runIndex.search(a, 'secretalpha')).toEqual([restored]);
    expect(runIndex.search(b, 'secretalpha', true)).toEqual([]);

    const abort = new Error('intentional rollback');
    expect(() => trigram!.store.transaction(() => {
      trigram!.store.append({ ...unrelated, body: 'UncommittedBeta replacement', revision: 2 });
      expect(runIndex.search(b, 'uncommittedbeta')).toHaveLength(1);
      throw abort;
    })).toThrow(abort);
    expect(runIndex.search(b, 'uncommittedbeta')).toEqual([]);
    expect(runIndex.read(a, original.id, 1)).toEqual(original);
    expect(runIndex.read(a, original.id, 2)).toEqual(corrected);

    scan.close();
    trigram.close();
    scan = open('scan');
    expect(scan.memory.search(a, 'secretalpha')).toEqual([restored]);
    expect(scan.memory.read(a, original.id, 3)).toEqual(disabled);
    expect(scan.memory.read(a, original.id, 4)).toEqual(removed);
    expect(scan.memory.search(b, 'secretalpha', true)).toEqual([]);
  } finally {
    scan.close();
    trigram?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
