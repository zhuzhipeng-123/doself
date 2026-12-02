import { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../../contracts/index.js';
import type { RunEvent } from '../../contracts/index.js';
import type { ControlStore, Delivery, Inbound, Interaction, Run, Task, TaskSpec } from '../../contracts/control.js';

const schema = `
  CREATE TABLE tasks (id TEXT PRIMARY KEY, active_revision INTEGER NOT NULL, enabled INTEGER NOT NULL,
    FOREIGN KEY (id, active_revision) REFERENCES task_revisions(task_id, revision) DEFERRABLE INITIALLY DEFERRED);
  CREATE TABLE task_revisions (task_id TEXT NOT NULL REFERENCES tasks(id), revision INTEGER NOT NULL,
    body TEXT NOT NULL, PRIMARY KEY (task_id, revision));
  CREATE TABLE runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, revision INTEGER NOT NULL, slot TEXT,
    state TEXT NOT NULL, body TEXT NOT NULL, UNIQUE (task_id, slot),
    FOREIGN KEY (task_id, revision) REFERENCES task_revisions(task_id, revision));
  CREATE INDEX runs_by_state ON runs(task_id, state);
  CREATE TABLE events (run_id TEXT NOT NULL REFERENCES runs(id), seq INTEGER NOT NULL,
    event_id TEXT NOT NULL UNIQUE, body TEXT NOT NULL, PRIMARY KEY (run_id, seq));
  CREATE TABLE attempts (run_id TEXT NOT NULL REFERENCES runs(id), number INTEGER NOT NULL,
    lease_epoch INTEGER NOT NULL, worker_id TEXT NOT NULL, lease_until INTEGER NOT NULL,
    PRIMARY KEY(run_id, number));
  CREATE TABLE intents (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL);
  CREATE TABLE interactions (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
    state TEXT NOT NULL, body TEXT NOT NULL);
  CREATE UNIQUE INDEX one_open_interaction ON interactions(run_id) WHERE state = 'open';
  CREATE TABLE inbound (channel TEXT NOT NULL, account TEXT NOT NULL, remote_id TEXT NOT NULL,
    payload TEXT NOT NULL, PRIMARY KEY(channel, account, remote_id));
  CREATE TABLE outbox (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
    state TEXT NOT NULL, payload TEXT NOT NULL);
`;

function decode<T>(row: Record<string, unknown> | undefined): T | undefined {
  return row ? JSON.parse(String(row.body)) as T : undefined;
}

export class SqliteControlStore implements ControlStore {
  readonly db: DatabaseSync;
  private closed = false;

  constructor(filename: string, busyMs = 250) {
    this.db = new DatabaseSync(filename, { enableForeignKeyConstraints: true });
    try {
      if (!Number.isSafeInteger(busyMs) || busyMs < 0) throw new Error('Invalid SQLite busy timeout');
      this.db.exec(`PRAGMA busy_timeout=${busyMs}; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;`);
      this.transaction(() => {
        const version = this.db.prepare('PRAGMA user_version').get()?.user_version;
        if (version === 0) this.db.exec(`${schema} PRAGMA user_version=1;`);
        else if (version !== 1) throw new DomainError('INCOMPATIBLE', `SQLite schema: ${version}`);
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  transaction<T>(work: () => T): T {
    let began = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      began = true;
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (began) this.db.exec('ROLLBACK');
      if (error && typeof error === 'object' && 'errcode' in error &&
          typeof error.errcode === 'number' && [5, 6].includes(error.errcode & 255)) {
        throw new DomainError('TRANSIENT', 'SQLite is busy', true);
      }
      throw error;
    }
  }

  close() {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }

  diagnostics() {
    const engine = this.db.prepare('SELECT sqlite_version() AS version, sqlite_source_id() AS sourceId').get();
    return {
      ...engine,
      journalMode: this.db.prepare('PRAGMA journal_mode').get()?.journal_mode,
      foreignKeys: this.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys,
      integrity: this.db.prepare('PRAGMA integrity_check').get()?.integrity_check,
      foreignKeyErrors: this.db.prepare('PRAGMA foreign_key_check').all().length,
    };
  }

  task(id: string): Task | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
    return row && { id, revision: Number(row.active_revision), enabled: row.enabled === 1 };
  }

  tasks(): Task[] {
    return this.db.prepare('SELECT id,active_revision,enabled FROM tasks ORDER BY id').all()
      .map(row => ({ id: String(row.id), revision: Number(row.active_revision), enabled: row.enabled === 1 }));
  }

  revision(taskId: string, revision: number) {
    return decode<TaskSpec>(this.db.prepare('SELECT body FROM task_revisions WHERE task_id=? AND revision=?').get(taskId, revision));
  }

  saveTask(task: Task) {
    this.db.prepare(`
      INSERT INTO tasks VALUES (?, ?, ?) ON CONFLICT(id)
      DO UPDATE SET enabled=excluded.enabled, active_revision=excluded.active_revision
    `).run(task.id, task.revision, Number(task.enabled));
  }

  saveRevision(taskId: string, revision: number, spec: TaskSpec) {
    this.db.prepare('INSERT INTO task_revisions VALUES (?,?,?)').run(taskId, revision, JSON.stringify(spec));
  }

  run(id: string) {
    return decode<Run>(this.db.prepare('SELECT body FROM runs WHERE id=?').get(id));
  }

  runForSlot(taskId: string, slot: string) {
    return decode<Run>(this.db.prepare('SELECT body FROM runs WHERE task_id=? AND slot=?').get(taskId, slot));
  }

  hasRunning(taskId: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM runs WHERE task_id=? AND state='running'").get(taskId));
  }

  runs(taskId?: string) {
    const rows = taskId === undefined
      ? this.db.prepare('SELECT body FROM runs ORDER BY rowid DESC').all()
      : this.db.prepare('SELECT body FROM runs WHERE task_id=? ORDER BY rowid DESC').all(taskId);
    return rows.map(row => decode<Run>(row)!);
  }

  saveRun(run: Run) {
    this.db.prepare(`
      INSERT INTO runs (id,task_id,revision,slot,state,body) VALUES (?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state, body=excluded.body
    `).run(run.id, run.taskId, run.revision, run.logicalSlot ?? null, run.state, JSON.stringify(run));
    if (run.workerId && run.leaseUntil !== undefined) {
      this.db.prepare(`
        INSERT INTO attempts VALUES (?,?,?,?,?) ON CONFLICT(run_id,number)
        DO UPDATE SET lease_until=excluded.lease_until
      `).run(run.id, run.attempt, run.leaseEpoch, run.workerId, run.leaseUntil);
    }
  }

  events(runId: string, after = 0) {
    return this.db.prepare('SELECT body FROM events WHERE run_id=? AND seq>? ORDER BY seq')
      .all(runId, after).map(row => decode<RunEvent>(row)!);
  }

  appendEvent(event: RunEvent) {
    this.db.prepare('INSERT INTO events VALUES (?,?,?,?)')
      .run(event.runId, event.seq, event.eventId, JSON.stringify(event));
  }

  intent(key: string) {
    const row = this.db.prepare('SELECT fingerprint, result FROM intents WHERE key=?').get(key);
    return row && { fingerprint: String(row.fingerprint), result: String(row.result) };
  }

  saveIntent(key: string, fingerprint: string, result: string) {
    this.db.prepare('INSERT INTO intents VALUES (?,?,?)').run(key, fingerprint, result);
  }

  interaction(id: string) {
    return decode<Interaction>(this.db.prepare('SELECT body FROM interactions WHERE id=?').get(id));
  }

  openInteraction(runId: string) {
    return decode<Interaction>(this.db.prepare("SELECT body FROM interactions WHERE run_id=? AND state='open'").get(runId));
  }

  interactions(principal: string) {
    return this.db.prepare(`
      SELECT body FROM interactions WHERE json_extract(body, '$.principal')=?
      ORDER BY state='open' DESC, rowid DESC
    `).all(principal).map(row => decode<Interaction>(row)!);
  }

  saveInteraction(interaction: Interaction) {
    this.db.prepare(`
      INSERT INTO interactions VALUES (?,?,?,?) ON CONFLICT(id)
      DO UPDATE SET state=excluded.state, body=excluded.body
    `).run(interaction.id, interaction.runId, interaction.state, JSON.stringify(interaction));
  }

  saveInbound({ channel, account, remoteId, payload }: Inbound) {
    this.db.prepare('INSERT INTO inbound VALUES (?,?,?,?)').run(channel, account, remoteId, JSON.stringify(payload));
  }

  delivery(id: string): Delivery | undefined {
    return decode<Delivery>(this.db.prepare('SELECT payload AS body FROM outbox WHERE id=?').get(id));
  }

  deliveries(state?: Delivery['state']) {
    const rows = state ? this.db.prepare('SELECT payload AS body FROM outbox WHERE state=? ORDER BY rowid').all(state)
      : this.db.prepare('SELECT payload AS body FROM outbox ORDER BY rowid DESC LIMIT 100').all();
    return rows.map(row => decode<Delivery>(row)!);
  }

  deliveriesForRun(runId: string) {
    return this.db.prepare('SELECT payload AS body FROM outbox WHERE run_id=? ORDER BY rowid').all(runId)
      .map(row => decode<Delivery>(row)!);
  }

  deliveryByReceipt(receipt: string) {
    return decode<Delivery>(this.db.prepare("SELECT payload AS body FROM outbox WHERE json_extract(payload,'$.receipt')=? ORDER BY rowid DESC LIMIT 1")
      .get(receipt));
  }

  saveDelivery(entry: Delivery) {
    this.db.prepare(`
      INSERT INTO outbox VALUES (?,?,?,?) ON CONFLICT(id)
      DO UPDATE SET state=excluded.state, payload=excluded.payload
    `).run(entry.id, entry.runId, entry.state, JSON.stringify(entry));
  }
}
