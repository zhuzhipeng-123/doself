import type { DatabaseSync } from 'node:sqlite';
import type { StudioCandidate, StudioRelease, StudioReleaseStore } from '../../contracts/studio.js';

export function createSqliteStudioReleaseStore(db: DatabaseSync, transaction: StudioReleaseStore['transaction']): StudioReleaseStore {
  transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS studio_candidates (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES studio_sessions(id), body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS studio_candidates_session ON studio_candidates(session_id);
    CREATE TABLE IF NOT EXISTS studio_releases (
      candidate_id TEXT NOT NULL REFERENCES studio_candidates(id), operation TEXT NOT NULL,
      task_id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(candidate_id,operation), FOREIGN KEY(task_id,revision) REFERENCES task_revisions(task_id,revision)
    );
  `));
  return {
    transaction,
    candidate(id) {
      const row = db.prepare('SELECT body FROM studio_candidates WHERE id=?').get(id);
      return row ? JSON.parse(String(row.body)) as StudioCandidate : undefined;
    },
    candidates(sessionId) {
      return db.prepare('SELECT body FROM studio_candidates WHERE session_id=? ORDER BY rowid DESC').all(sessionId)
        .map(row => JSON.parse(String(row.body)) as StudioCandidate);
    },
    saveCandidate(candidate) {
      db.prepare('INSERT INTO studio_candidates VALUES(?,?,?)')
        .run(candidate.id, candidate.sessionId, JSON.stringify(candidate));
    },
    decisions(candidateId) {
      return db.prepare('SELECT body FROM studio_releases WHERE candidate_id=? ORDER BY rowid').all(candidateId)
        .map(row => JSON.parse(String(row.body)) as StudioRelease);
    },
    saveDecision(release) {
      db.prepare('INSERT INTO studio_releases VALUES(?,?,?,?,?)')
        .run(release.candidateId, release.operation, release.taskId, release.revision, JSON.stringify(release));
    },
  };
}
