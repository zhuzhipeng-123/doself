import type { DatabaseSync } from 'node:sqlite';
import type { StudioSession, StudioStore } from '../../contracts/studio.js';

export function createSqliteStudioStore(db: DatabaseSync, transaction: StudioStore['transaction']): StudioStore {
  transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS studio_sessions (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, base_revision INTEGER NOT NULL, body TEXT NOT NULL,
      FOREIGN KEY(task_id,base_revision) REFERENCES task_revisions(task_id,revision)
    );
  `));
  return {
    transaction,
    get(id) {
      const row = db.prepare('SELECT body FROM studio_sessions WHERE id=?').get(id);
      return row ? JSON.parse(String(row.body)) as StudioSession : undefined;
    },
    save(session) {
      db.prepare(`
        INSERT INTO studio_sessions VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body
      `).run(session.id, session.target.taskId, session.target.baseRevision, JSON.stringify(session));
    },
  };
}
