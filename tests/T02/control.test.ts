import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Control } from '../../src/control/index.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { dailySlots } from '../../plugins/scheduler/index.js';

let dir: string;
let file: string;
let stores: SqliteControlStore[];
let clock: number;
const spec = { title: 'Reading', kind: 'automation', timezone: 'Asia/Singapore',
  steps: [{ id: 'fetch', kind: 'deterministic', capability: 'fetch-feed@1' }], modelBudget: 0 };

function open() {
  const store = new SqliteControlStore(file, 30);
  stores.push(store);
  return { store, control: new Control(store, { now: () => clock, leaseMs: 50 }) };
}

function enqueue(control: Control, options = {}) {
  return control.startRun({ taskId: 'reading', triggerId: 'manual', principal: 'local',
    cause: 'manual', idempotencyKey: 'request-1', hop: 0, ...options });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doself-control-'));
  file = join(dir, 'control.sqlite');
  stores = [];
  clock = Date.parse('2026-11-30T01:00:00Z');
});
afterEach(() => {
  stores.forEach(store => store.close());
  rmSync(dir, { recursive: true, force: true });
});

it('T02-C01 deduplicates triggers in a slot and fences SQLite writer conflicts', async () => {
  const { store, control } = open();
  const other = open().control;
  control.createTask('reading', spec);
  control.createTask('news', { ...spec, kind: 'agent', modelBudget: 1 });
  const [a, b, c] = await Promise.all([
    Promise.resolve().then(() => enqueue(control, { triggerId: 'timer', logicalSlot: '2026-11-30' })),
    Promise.resolve().then(() => enqueue(other, { triggerId: 'planner', logicalSlot: '2026-11-30' })),
    Promise.resolve().then(() => enqueue(other, { taskId: 'news' })),
  ]);
  expect(a.run.id).toBe(b.run.id);
  expect(b.disposition).toBe('duplicate');
  expect(c.run.id).not.toBe(a.run.id);
  expect(() => enqueue(control, { triggerId: 'timer', logicalSlot: '2026-12-01' }))
    .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  expect(control.claim(a.run.id, 'first').run.bindings).toEqual(spec);
  expect(other.claim(c.run.id, 'second').run.state).toBe('running');
  const reader = new DatabaseSync(file);
  try {
    reader.exec('BEGIN');
    reader.prepare('SELECT * FROM runs').all();
    expect(() => enqueue(other, { idempotencyKey: 'under-lock' }))
      .toThrow(expect.objectContaining({ code: 'TRANSIENT' }));
    reader.exec('ROLLBACK');
    const unlocked = enqueue(other, { idempotencyKey: 'under-lock' });
    expect(unlocked.disposition).toBe('queued');
    expect(() => other.claim(unlocked.run.id, 'second')).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  } finally {
    reader.close();
  }
  expect(store.diagnostics()).toMatchObject({ journalMode: 'delete', foreignKeys: 1, integrity: 'ok', foreignKeyErrors: 0 });
  const inspected = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA foreign_keys=ON');
    console.log(JSON.stringify({
      count: db.prepare('SELECT count(*) AS n FROM runs').get().n,
      integrity: db.prepare('PRAGMA integrity_check').get().integrity_check,
      foreignKeyErrors: db.prepare('PRAGMA foreign_key_check').all().length
    }));
  `, file], { encoding: 'utf8' }));
  expect(inspected).toEqual({ count: 3, integrity: 'ok', foreignKeyErrors: 0 });
});

it('T02-C02 recovers safe crashes and rejects old workers', () => {
  const { store, control } = open();
  control.createTask('reading', spec);
  const safe = enqueue(control).run;
  const first = control.claim(safe.id, 'first');
  store.close();
  clock += 51;
  const restarted = open().control;
  restarted.recover();
  const second = restarted.claim(safe.id, 'second');
  expect(second.lease.leaseEpoch).toBeGreaterThan(first.lease.leaseEpoch);
  expect(() => restarted.report(first.lease, { kind: 'succeeded' })).toThrow(expect.objectContaining({ code: 'STALE_LEASE' }));
  const pendingEffect = restarted.report(second.lease, { kind: 'effect_pending', effectId: 'external-payment' });
  clock += 51;
  restarted.recover();
  expect(restarted.run(safe.id)).toMatchObject({ state: 'waiting_user', reason: 'RECONCILIATION_REQUIRED' });
  expect(() => restarted.report(pendingEffect.lease, { kind: 'succeeded' }))
    .toThrow(expect.objectContaining({ code: 'STALE_LEASE' }));
  expect(restarted.events(safe.id).map(event => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
});

it('T02-C03 persists waits and makes replies single-use across restarts and channels', () => {
  const { store, control } = open();
  control.createTask('reading', spec);
  const { run } = enqueue(control);
  const { lease } = control.claim(run.id, 'worker');
  control.report(lease, { kind: 'wait', interactionId: 'approval', principal: 'local',
    expiresAt: new Date(clock + 600).toISOString(), continuation: 'after-approval' });
  store.close();
  const resumed = open().control;
  const answer = { interactionId: 'approval', responseId: 'response-1', principal: 'local', value: true };
  expect(() => resumed.reply({ ...answer, principal: 'stranger' })).toThrow(expect.objectContaining({ code: 'DENIED' }));
  expect(resumed.reply(answer)).toMatchObject({ runId: run.id, duplicate: false, state: 'queued' });
  expect(resumed.reply(answer)).toMatchObject({ runId: run.id, duplicate: true, state: 'queued' });
  expect(() => resumed.reply({ ...answer, responseId: 'phone-2', value: false }))
    .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  expect(resumed.run(run.id)).toMatchObject({ checkpoint: 'after-approval', modelCalls: 0 });
  const inbound = { channel: 'fixture', account: 'a', remoteId: 'r1', payload: { value: true } };
  expect(resumed.receive(inbound).duplicate).toBe(false);
  expect(resumed.receive(inbound).duplicate).toBe(true);
  expect(resumed.receive({ ...inbound, account: 'b' }).duplicate).toBe(false);
  expect(() => resumed.receive({ ...inbound, payload: false })).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  const again = resumed.claim(run.id, 'worker');
  expect(() => resumed.report(again.lease, { kind: 'succeeded' }, () => { throw new Error('cannot persist artifact'); },
    { id: 'delivery-1', payload: 'fixture' })).toThrow('cannot persist artifact');
  expect(resumed.run(run.id).state).toBe('running');
  resumed.report(again.lease, { kind: 'succeeded' }, undefined, { id: 'delivery-1', payload: 'fixture' });
  expect(resumed.updateDelivery('delivery-1', 'sending').runId).toBe(run.id);
  expect(resumed.updateDelivery('delivery-1', 'unknown').state).toBe('unknown');
  expect(() => resumed.updateDelivery('delivery-1', 'sending')).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  resumed.setEnabled('reading', false);
  expect(() => enqueue(resumed, { idempotencyKey: 'disabled' })).toThrow(expect.objectContaining({ code: 'DENIED' }));
  expect(resumed.run(run.id).id).toBe(run.id);
});

it('T02-C04 pauses at a safe point, bounds retries and cancels stale results', () => {
  const { control } = open();
  control.createTask('reading', spec);
  const run = enqueue(control, { deadline: new Date(clock + 1_000).toISOString() }).run;
  const first = control.claim(run.id, 'worker');
  control.command({ runId: run.id, requestId: 'pause', expectedRevision: first.run.stateVersion, action: 'pause', reason: 'fixture' });
  const paused = control.report({ ...first.lease, expectedSeq: 3 }, { kind: 'checkpoint', checkpoint: 'fetch' });
  expect(paused.run.state).toBe('paused');
  control.command({ runId: run.id, requestId: 'resume', expectedRevision: paused.run.stateVersion, action: 'resume', reason: 'fixture' });
  const second = control.claim(run.id, 'worker');
  const retry = control.report(second.lease, { kind: 'failed', code: 'TRANSIENT', retryable: true, exitCode: 5 });
  expect(retry.run).toMatchObject({ state: 'queued', attempt: 2 });
  expect(() => control.claim(run.id, 'worker')).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  clock += 200;
  const third = control.claim(run.id, 'worker');
  const cancel = { runId: run.id, requestId: 'cancel', expectedRevision: third.run.stateVersion, action: 'cancel', reason: 'fixture' };
  expect(control.command(cancel).cancelRequested).toBe(true);
  expect(control.command(cancel).cancelRequested).toBe(true);
  expect(() => control.report(third.lease, { kind: 'succeeded' }))
    .toThrow(expect.objectContaining({ code: 'STALE_LEASE' }));
  const stopping = control.heartbeat(third.lease);
  expect(stopping.cancelRequested).toBe(true);
  const cancelled = control.report(stopping.lease, { kind: 'cancelled' });
  expect(cancelled.run.state).toBe('cancelled');
  const timing = enqueue(control, { idempotencyKey: 'short', deadline: new Date(clock + 10).toISOString() }).run;
  const expired = control.claim(timing.id, 'worker');
  clock += 11;
  control.recover();
  expect(control.run(timing.id)).toMatchObject({ state: 'failed', reason: 'TIMEOUT' });
  expect(() => control.report(expired.lease, { kind: 'succeeded' }))
    .toThrow(expect.objectContaining({ code: 'STALE_LEASE' }));
  expect(dailySlots({ weekday: undefined, hour: 9, minute: 0, timezone: 'Asia/Singapore',
    from: Date.parse('2026-11-28T00:00:00Z'), to: clock, policy: 'latest', limit: 3 }))
    .toEqual(['2026-11-30']);
});
