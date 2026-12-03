import type { DatabaseSync } from 'node:sqlite';
import type { StudioDevelopmentJob, StudioNativeTurn } from '../../contracts/studio.js';

export function sqliteStudioDevelopment(db: DatabaseSync, transaction: <T>(work: () => T) => T) {
  transaction(() => db.exec(`CREATE TABLE IF NOT EXISTS doself_development_jobs (
    run_id TEXT PRIMARY KEY REFERENCES runs(id), body TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS doself_native_studio_sessions (
    studio_session_id TEXT NOT NULL REFERENCES studio_sessions(id), configuration_hash TEXT NOT NULL,
    adapter TEXT NOT NULL, native_session_id TEXT NOT NULL,
    PRIMARY KEY(studio_session_id,configuration_hash,adapter)
  );
  CREATE TABLE IF NOT EXISTS doself_native_studio_automation_sessions (
    studio_session_id TEXT NOT NULL REFERENCES studio_automation_sessions(id), configuration_hash TEXT NOT NULL,
    adapter TEXT NOT NULL, native_session_id TEXT NOT NULL,
    PRIMARY KEY(studio_session_id,configuration_hash,adapter)
  )`));
  const table = (job: StudioDevelopmentJob) => job.kind === 'automation'
    ? 'doself_native_studio_automation_sessions' : 'doself_native_studio_sessions';
  return {
    get(runId: string): StudioDevelopmentJob | undefined {
      const row = db.prepare('SELECT body FROM doself_development_jobs WHERE run_id=?').get(runId);
      return row ? JSON.parse(String(row.body)) as StudioDevelopmentJob : undefined;
    },
    save(runId: string, job: StudioDevelopmentJob) {
      db.prepare('INSERT INTO doself_development_jobs VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET body=excluded.body')
        .run(runId, JSON.stringify(job));
    },
    nativeId(job: StudioDevelopmentJob, adapter: StudioNativeTurn['adapter']) {
      const value = db.prepare(`SELECT native_session_id FROM ${table(job)} WHERE studio_session_id=? AND configuration_hash=? AND adapter=?`)
        .get(job.sessionId, job.configurationHash, adapter)?.native_session_id;
      return typeof value === 'string' ? value : undefined;
    },
    saveNative(job: StudioDevelopmentJob, native: StudioNativeTurn) {
      db.prepare(`INSERT INTO ${table(job)} VALUES (?,?,?,?) ON CONFLICT(studio_session_id,configuration_hash,adapter)
        DO UPDATE SET native_session_id=excluded.native_session_id`).run(job.sessionId, job.configurationHash, native.adapter, native.sessionId);
    },
  };
}
