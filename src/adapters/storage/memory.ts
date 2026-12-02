import type { DatabaseSync } from 'node:sqlite';
import type { MemoryRevision, MemoryStore } from '../../contracts/memory.js';

function decode(row: Record<string, unknown> | undefined) {
  return row ? JSON.parse(String(row.body)) as MemoryRevision : undefined;
}

export function sqliteMemoryStore(db: DatabaseSync, transaction: MemoryStore['transaction']): MemoryStore {
  transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS doself_memory_revisions (
      id TEXT NOT NULL, revision INTEGER NOT NULL, owner_task TEXT, body TEXT NOT NULL, PRIMARY KEY(id, revision)
    );
    CREATE INDEX IF NOT EXISTS doself_memory_scope ON doself_memory_revisions(owner_task, id, revision);
  `));
  const visible = '(m.owner_task = ? OR (m.owner_task IS NULL AND ? = 1))';
  const latest = 'm.revision = (SELECT MAX(r.revision) FROM doself_memory_revisions r WHERE r.id = m.id)';
  const head = db.prepare(`SELECT m.body FROM doself_memory_revisions m WHERE ${visible} AND m.id = ? AND ${latest}`);
  const revision = db.prepare(`SELECT m.body FROM doself_memory_revisions m WHERE ${visible} AND m.id = ? AND m.revision = ?`);
  const heads = db.prepare(`SELECT m.body FROM doself_memory_revisions m WHERE ${visible} AND ${latest} ORDER BY m.id`);
  const append = db.prepare('INSERT INTO doself_memory_revisions VALUES (?, ?, ?, ?)');
  return {
    transaction,
    get(access, id, version) {
      const args = [access.taskId, Number(access.readGlobal), id] as const;
      return decode(version === undefined ? head.get(...args) : revision.get(...args, version));
    },
    heads(access) {
      return heads.all(access.taskId, Number(access.readGlobal)).map(row => decode(row)!);
    },
    append(value) {
      append.run(value.id, value.revision, value.scope.kind === 'task' ? value.scope.taskId : null, JSON.stringify(value));
    },
  };
}
