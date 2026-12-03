import type { DatabaseSync } from 'node:sqlite';
import type { StudioAutomationCandidate, StudioCandidate, StudioRelease, StudioReleaseStore } from '../../contracts/studio.js';

export function createSqliteStudioReleaseStore<Candidate extends StudioCandidate | StudioAutomationCandidate = StudioCandidate>(
  db: DatabaseSync, transaction: StudioReleaseStore['transaction'], kind: 'reading' | 'automation' = 'reading',
): StudioReleaseStore<Candidate> {
  const prefix = kind === 'automation' ? 'studio_automation' : 'studio';
  transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS ${prefix}_candidates (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES ${prefix}_sessions(id), body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ${prefix}_candidates_session ON ${prefix}_candidates(session_id);
    CREATE TABLE IF NOT EXISTS ${prefix}_releases (
      candidate_id TEXT NOT NULL REFERENCES ${prefix}_candidates(id), operation TEXT NOT NULL,
      task_id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(candidate_id,operation), FOREIGN KEY(task_id,revision) REFERENCES task_revisions(task_id,revision)
    );
  `));
  return {
    transaction,
    candidate(id) {
      const row = db.prepare(`SELECT body FROM ${prefix}_candidates WHERE id=?`).get(id);
      return row ? JSON.parse(String(row.body)) as Candidate : undefined;
    },
    candidates(sessionId) {
      return db.prepare(`SELECT body FROM ${prefix}_candidates WHERE session_id=? ORDER BY rowid DESC`).all(sessionId)
        .map(row => JSON.parse(String(row.body)) as Candidate);
    },
    saveCandidate(candidate) {
      db.prepare(`INSERT INTO ${prefix}_candidates VALUES(?,?,?)`)
        .run(candidate.id, candidate.sessionId, JSON.stringify(candidate));
    },
    decisions(candidateId) {
      return db.prepare(`SELECT body FROM ${prefix}_releases WHERE candidate_id=? ORDER BY rowid`).all(candidateId)
        .map(row => JSON.parse(String(row.body)) as StudioRelease);
    },
    saveDecision(release) {
      db.prepare(`INSERT INTO ${prefix}_releases VALUES(?,?,?,?,?)`)
        .run(release.candidateId, release.operation, release.taskId, release.revision, JSON.stringify(release));
    },
  };
}
