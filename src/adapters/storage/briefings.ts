import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../../contracts/index.js';
import type { Briefing, BriefingFeedback, BriefingKind, NewsCollection, OfferItem, OfferProbe, OfferProbeResult } from '../../contracts/briefing.js';

function decode<T>(row: Record<string, unknown> | undefined): T | undefined {
  return row ? JSON.parse(String(row.body)) as T : undefined;
}

export function sqliteBriefings(db: DatabaseSync, transaction: <T>(work: () => T) => T) {
  transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS doself_briefings (
      id TEXT PRIMARY KEY, run_id TEXT UNIQUE NOT NULL REFERENCES runs(id), kind TEXT NOT NULL,
      created_at TEXT NOT NULL, body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS doself_briefing_feedback (
      id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL REFERENCES doself_briefings(id), at TEXT NOT NULL, body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS doself_briefing_feedback_artifact ON doself_briefing_feedback(artifact_id);
    CREATE TABLE IF NOT EXISTS doself_briefing_feedback_aliases (
      id TEXT PRIMARY KEY, feedback_id TEXT NOT NULL REFERENCES doself_briefing_feedback(id)
    );
    CREATE TABLE IF NOT EXISTS doself_offer_probes (
      run_id TEXT PRIMARY KEY REFERENCES runs(id), artifact_id TEXT NOT NULL REFERENCES doself_briefings(id),
      item_key TEXT NOT NULL, input TEXT NOT NULL, result TEXT
    );
    CREATE TABLE IF NOT EXISTS doself_offer_backoff (
      id TEXT PRIMARY KEY, retry_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS doself_news_collections (
      run_id TEXT PRIMARY KEY REFERENCES runs(id), editor_run_id TEXT UNIQUE REFERENCES runs(id),
      needs_editor INTEGER NOT NULL, body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS doself_news_cursors (
      task_id TEXT NOT NULL REFERENCES tasks(id), source_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (task_id, source_id)
    );
    CREATE TABLE IF NOT EXISTS doself_news_versions (
      task_id TEXT NOT NULL REFERENCES tasks(id), version_ref TEXT NOT NULL, normalized_url TEXT NOT NULL,
      first_run_id TEXT NOT NULL REFERENCES runs(id), body TEXT NOT NULL, PRIMARY KEY (task_id, version_ref)
    );
    CREATE TABLE IF NOT EXISTS doself_news_editor_results (
      run_id TEXT PRIMARY KEY REFERENCES runs(id), body TEXT NOT NULL
    );
  `));
  return {
    get(id: string) {
      return decode<Briefing>(db.prepare('SELECT body FROM doself_briefings WHERE id=?').get(id));
    },
    list(kind: BriefingKind, limit = 30) {
      return db.prepare("SELECT body FROM doself_briefings WHERE kind=? AND json_extract(body,'$.taskId') IS NULL ORDER BY created_at DESC, rowid DESC LIMIT ?")
        .all(kind, limit).map(row => decode<Briefing>(row)!);
    },
    forRun(runId: string) {
      return decode<Briefing>(db.prepare('SELECT body FROM doself_briefings WHERE run_id=?').get(runId));
    },
    newsCollection(runId: string) {
      return decode<NewsCollection>(db.prepare('SELECT body FROM doself_news_collections WHERE run_id=?').get(runId));
    },
    editorRun(runId: string) {
      const value = db.prepare('SELECT editor_run_id FROM doself_news_collections WHERE run_id=?').get(runId)?.editor_run_id;
      return typeof value === 'string' ? value : undefined;
    },
    createProbe(runId: string, input: OfferProbe) {
      db.prepare('INSERT INTO doself_offer_probes VALUES (?,?,?,?,NULL)').run(runId, input.artifactId, input.itemKey, JSON.stringify(input));
    },
    offerBackoff(id: string) {
      const row = db.prepare('SELECT retry_at FROM doself_offer_backoff WHERE id=?').get(id);
      return row ? Number(row.retry_at) : undefined;
    },
    setOfferBackoff(id: string, retryAt: number) {
      db.prepare(`INSERT INTO doself_offer_backoff VALUES (?,?) ON CONFLICT(id) DO UPDATE SET retry_at=max(retry_at,excluded.retry_at)`)
        .run(id, retryAt);
    },
    currentOffer(itemKey: string) {
      return decode<OfferItem>(db.prepare(`SELECT i.value AS body FROM
        (SELECT body FROM doself_briefings WHERE kind='offers' ORDER BY created_at DESC,rowid DESC LIMIT 1) AS issue
        JOIN json_each(issue.body,'$.items') AS i WHERE json_extract(i.value,'$.itemKey')=?`).get(itemKey));
    },
    probe(runId: string) {
      return decode<OfferProbe>(db.prepare('SELECT input AS body FROM doself_offer_probes WHERE run_id=?').get(runId));
    },
    probeResult(runId: string) {
      return decode<OfferProbeResult>(db.prepare('SELECT result AS body FROM doself_offer_probes WHERE run_id=? AND result IS NOT NULL')
        .get(runId));
    },
    saveProbe(value: OfferProbeResult) {
      db.prepare('UPDATE doself_offer_probes SET result=? WHERE run_id=?').run(JSON.stringify(value), value.runId);
    },
    lastProbe(artifactId: string, itemKey: string) {
      return decode<OfferProbeResult>(db.prepare('SELECT result AS body FROM doself_offer_probes WHERE artifact_id=? AND item_key=? AND result IS NOT NULL ORDER BY rowid DESC LIMIT 1')
        .get(artifactId, itemKey));
    },
    save(issue: Briefing) {
      db.prepare('INSERT INTO doself_briefings VALUES (?, ?, ?, ?, ?)')
        .run(issue.id, issue.runId, issue.kind, issue.createdAt, JSON.stringify(issue));
    },
    feedbackFor(id: string) {
      return db.prepare('SELECT body FROM doself_briefing_feedback WHERE artifact_id=? ORDER BY at DESC')
        .all(id).map(row => decode<BriefingFeedback>(row)!);
    },
    addFeedback(input: Omit<BriefingFeedback, 'at'>, at: string) {
      return transaction(() => {
        const old = decode<BriefingFeedback>(db.prepare(`SELECT body FROM doself_briefing_feedback
          WHERE id=coalesce((SELECT feedback_id FROM doself_briefing_feedback_aliases WHERE id=?),?)`).get(input.id, input.id));
        if (old) {
          if (old.artifactId !== input.artifactId || old.itemKey !== input.itemKey || old.kind !== input.kind ||
              old.text !== input.text || old.score !== input.score) {
            throw new DomainError('CONFLICT', '反馈标识已被使用');
          }
          return old;
        }
        const issue = decode<Briefing>(db.prepare('SELECT body FROM doself_briefings WHERE id=?').get(input.artifactId));
        if (!issue?.items.some(item => item.itemKey === input.itemKey)) throw new DomainError('NOT_FOUND', '找不到要反馈的条目');
        const equivalent = decode<BriefingFeedback>(db.prepare(`SELECT body FROM doself_briefing_feedback WHERE artifact_id=?
          AND json_extract(body,'$.itemKey')=? AND json_extract(body,'$.kind')=? AND json_extract(body,'$.text') IS ?
          AND json_extract(body,'$.score') IS ? ORDER BY rowid LIMIT 1`).get(input.artifactId, input.itemKey, input.kind, input.text ?? null, input.score ?? null));
        if (equivalent) {
          db.prepare('INSERT INTO doself_briefing_feedback_aliases VALUES (?,?)').run(input.id, equivalent.id);
          return equivalent;
        }
        const entry = { ...input, at };
        db.prepare('INSERT INTO doself_briefing_feedback VALUES (?, ?, ?, ?)')
          .run(entry.id, entry.artifactId, entry.at, JSON.stringify(entry));
        return entry;
      });
    },
  };
}
