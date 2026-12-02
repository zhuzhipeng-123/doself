import type { DatabaseSync } from 'node:sqlite';
import type { DreamProposal, DreamRunResult } from '../../contracts/dream.js';
import { DomainError } from '../../contracts/index.js';

export function sqliteDream(db: DatabaseSync, transaction: <T>(work: () => T) => T) {
  transaction(() => db.exec(`CREATE TABLE IF NOT EXISTS doself_dream_proposals (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), state TEXT NOT NULL, created_at TEXT NOT NULL, body TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS doself_dream_results (
    run_id TEXT PRIMARY KEY REFERENCES runs(id), body TEXT NOT NULL
  );`));
  return {
    transaction,
    add(draft: DreamProposal) {
      db.prepare('INSERT OR IGNORE INTO doself_dream_proposals VALUES (?, ?, ?, ?, ?)')
        .run(draft.id, draft.runId, draft.state, draft.createdAt, JSON.stringify(draft));
    },
    get(id: string) {
      const row = db.prepare('SELECT body FROM doself_dream_proposals WHERE id=?').get(id);
      return row ? JSON.parse(String(row.body)) as DreamProposal : undefined;
    },
    list(taskId: string, pendingOnly = false) {
      return db.prepare(`SELECT body FROM doself_dream_proposals WHERE json_extract(body,'$.taskId')=?
        AND (?=0 OR state='pending') ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(taskId, Number(pendingOnly), pendingOnly ? 2000 : 100).map(row => JSON.parse(String(row.body)) as DreamProposal);
    },
    result(runId: string) {
      const row = db.prepare('SELECT body FROM doself_dream_results WHERE run_id=?').get(runId);
      return row ? JSON.parse(String(row.body)) as DreamRunResult : undefined;
    },
    saveResult(runId: string, value: DreamRunResult) {
      db.prepare('INSERT INTO doself_dream_results VALUES (?,?)').run(runId, JSON.stringify(value));
    },
    update(previous: DreamProposal['state'], proposal: DreamProposal) {
      const { changes } = db.prepare('UPDATE doself_dream_proposals SET state=?,body=? WHERE id=? AND state=?')
        .run(proposal.state, JSON.stringify(proposal), proposal.id, previous);
      if (!changes) throw new DomainError('CONFLICT', '整理候选状态已变化');
    },
  };
}
