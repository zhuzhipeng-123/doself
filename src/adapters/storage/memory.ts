import type { DatabaseSync } from 'node:sqlite';
import type { MemoryAccess, MemoryRetriever, MemoryRevision, MemoryStore } from '../../contracts/memory.js';

const visible = '(m.owner_task = ? OR (m.owner_task IS NULL AND ? = 1))';
const latest = 'm.revision = (SELECT MAX(r.revision) FROM doself_memory_revisions r WHERE r.id = m.id)';

function decode(row: Record<string, unknown> | undefined) {
  return row ? JSON.parse(String(row.body)) as MemoryRevision : undefined;
}

export function sqliteMemoryStore(db: DatabaseSync, transaction: MemoryStore['transaction'],
                                  retriever: MemoryRetriever = 'scan'): MemoryStore {
  transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS doself_memory_revisions (
      id TEXT NOT NULL, revision INTEGER NOT NULL, owner_task TEXT, body TEXT NOT NULL, PRIMARY KEY(id, revision)
    );
    CREATE INDEX IF NOT EXISTS doself_memory_scope ON doself_memory_revisions(owner_task, id, revision);
  `));
  const head = db.prepare(`SELECT m.body FROM doself_memory_revisions m WHERE ${visible} AND m.id = ? AND ${latest}`);
  const revision = db.prepare(`SELECT m.body FROM doself_memory_revisions m WHERE ${visible} AND m.id = ? AND m.revision = ?`);
  const heads = db.prepare(`SELECT m.body FROM doself_memory_revisions m WHERE ${visible} AND ${latest} ORDER BY m.id`);
  const append = db.prepare('INSERT INTO doself_memory_revisions VALUES (?, ?, ?, ?)');
  const matchingHeads = retriever === 'trigram' ? trigramLookup(db) : undefined;
  return {
    transaction,
    get(access, id, version) {
      const args = [access.taskId, Number(access.readGlobal), id] as const;
      return decode(version === undefined ? head.get(...args) : revision.get(...args, version));
    },
    heads(access) {
      return heads.all(access.taskId, Number(access.readGlobal)).map(row => decode(row)!);
    },
    matchingHeads,
    append(value) {
      append.run(value.id, value.revision, value.scope.kind === 'task' ? value.scope.taskId : null, JSON.stringify(value));
    },
  };
}

function trigramLookup(db: DatabaseSync) {
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS temp.doself_memory_search USING fts5(
    id UNINDEXED, revision UNINDEXED, folded, tokenize='trigram case_sensitive 1'
  )`);
  const highWaterMark = db.prepare('SELECT MAX(rowid) AS mark FROM doself_memory_revisions');
  highWaterMark.setReadBigInts(true);
  const mark = () => highWaterMark.get()?.mark;
  const source = db.prepare(`SELECT m.id, m.revision, m.body FROM doself_memory_revisions m WHERE ${latest}`);
  const insert = db.prepare('INSERT INTO temp.doself_memory_search(id, revision, folded) VALUES (?, ?, ?)');
  const matches = db.prepare(`SELECT m.body FROM doself_memory_revisions m JOIN temp.doself_memory_search s
    ON s.id = m.id AND s.revision = m.revision
    WHERE doself_memory_search MATCH ? AND ${visible} AND ${latest} ORDER BY m.id`);
  let indexedAt: ReturnType<typeof mark>;

  function rebuild() {
    db.exec('SAVEPOINT doself_memory_search_rebuild');
    try {
      db.exec('DELETE FROM temp.doself_memory_search');
      for (const row of source.iterate()) {
        const value = decode(row)!;
        const folded = value.body.toLowerCase().toWellFormed().replaceAll('\0', '\uFFFD');
        insert.run(String(row.id), Number(row.revision), folded);
      }
      db.exec('RELEASE doself_memory_search_rebuild');
    } catch (error) {
      db.exec('ROLLBACK TO doself_memory_search_rebuild; RELEASE doself_memory_search_rebuild');
      throw error;
    }
  }

  return (access: MemoryAccess, needle: string) => {
    if (db.isTransaction || !needle.isWellFormed() || needle.includes('\0') || [...needle].length < 3) return undefined;
    const current = mark();
    if (current !== indexedAt) {
      rebuild();
      indexedAt = current;
    }
    const phrase = `"${needle.replaceAll('"', '""')}"`;
    const rows = matches.all(phrase, access.taskId, Number(access.readGlobal));
    // A writer on another connection can commit between the index read and the final scoped SELECT.
    if (current !== mark()) {
      indexedAt = undefined;
      return undefined;
    }
    return rows.map(row => decode(row)!);
  };
}
