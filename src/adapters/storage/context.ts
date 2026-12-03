import type { DatabaseSync } from 'node:sqlite';
import type { ContextBinding, ContextRevision, ContextRevisionInfo, ContextStore, RunContextSnapshot } from '../../contracts/context.js';

function decode<T>(row: Record<string, unknown> | undefined) {
  return row ? JSON.parse(String(row.body)) as T : undefined;
}

export function createSqliteContextStore(db: DatabaseSync, transaction: ContextStore['transaction']): ContextStore {
  transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS doself_context_revisions (
      task_id TEXT NOT NULL REFERENCES tasks(id), revision INTEGER NOT NULL CHECK (revision > 0), body TEXT NOT NULL,
      PRIMARY KEY(task_id, revision)
    );
    CREATE TABLE IF NOT EXISTS doself_context_run_bindings (
      run_id TEXT PRIMARY KEY REFERENCES runs(id), task_id TEXT NOT NULL REFERENCES tasks(id),
      revision INTEGER NOT NULL CHECK (revision >= 0)
    );
    CREATE TABLE IF NOT EXISTS doself_context_run_snapshots (
      run_id TEXT NOT NULL REFERENCES doself_context_run_bindings(run_id), digest TEXT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(run_id, digest)
    );
  `));
  const head = db.prepare('SELECT body FROM doself_context_revisions WHERE task_id=? ORDER BY revision DESC LIMIT 1');
  const specific = db.prepare('SELECT body FROM doself_context_revisions WHERE task_id=? AND revision=?');
  const history = db.prepare(`SELECT json_remove(body, '$.modules') AS body FROM doself_context_revisions
    WHERE task_id=? ORDER BY revision DESC`);
  const append = db.prepare('INSERT INTO doself_context_revisions VALUES (?,?,?)');
  const binding = db.prepare('SELECT task_id, revision FROM doself_context_run_bindings WHERE run_id=?');
  const bind = db.prepare('INSERT INTO doself_context_run_bindings VALUES (?,?,?)');
  const record = db.prepare('INSERT INTO doself_context_run_snapshots VALUES (?,?,?) ON CONFLICT(run_id,digest) DO NOTHING');
  const snapshots = db.prepare(`SELECT s.body FROM doself_context_run_snapshots s
    JOIN doself_context_run_bindings b ON b.run_id=s.run_id WHERE b.task_id=? AND s.run_id=? ORDER BY s.rowid`);
  return {
    transaction,
    get(taskId, revision) { return decode<ContextRevision>(revision === undefined ? head.get(taskId) : specific.get(taskId, revision)); },
    history(taskId) { return history.all(taskId).map(row => decode<ContextRevisionInfo>(row)!); },
    append(value) { append.run(value.taskId, value.revision, JSON.stringify(value)); },
    binding(runId): ContextBinding | undefined {
      const row = binding.get(runId);
      return row && { runId, taskId: String(row.task_id), revision: Number(row.revision) };
    },
    bind(value) { bind.run(value.runId, value.taskId, value.revision); },
    record(value) { record.run(value.runId, value.digest, JSON.stringify(value)); },
    snapshots(taskId, runId) { return snapshots.all(taskId, runId).map(row => decode<RunContextSnapshot>(row)!); },
  };
}
