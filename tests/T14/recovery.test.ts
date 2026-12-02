import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { backupDatabase, restoreDatabase } from '../../src/adapters/backup/sqlite.js';
import { openChannelSpool } from '../../src/adapters/channels/spool.js';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { Control } from '../../src/control/index.js';

const route = { channel: 'feishu', account: 'a'.repeat(64), conversation: 'b'.repeat(64), principal: 'local' };
const firstMessage = { ...route, eventRef: 'e'.repeat(64), messageRef: 'f'.repeat(64), text: '演示' };
const feed = { id: 'fixture', name: 'Fixture', url: 'https://example.com/rss' };
const appOptions = { lockDigest: 'fixture', sources: [feed], collect: async () => ({ status: 'updated' as const,
  items: [{ key: 'a1', title: 'Durable sample', url: 'https://example.com/a1', excerpt: 'Recovery fixture', publishedAt: null, github: [] }],
  httpStatus: 200, hash: 'fixture', exitCode: 0, error: null }) };

it('T14-C01 restores committed artifacts and channel spools and rejects a corrupt component before opening a destination', async () => {
  const root = mkdtempSync(join(tmpdir(), 'doself-备份-'));
  const database = join(root, 'main.sqlite');
  const spoolFile = join(root, 'messages.sqlite');
  const archiveDir = join(root, '归档');
  const recovered = join(root, '恢复');
  const secret = 'separate-config-secret-fixture-marker';
  writeFileSync(join(root, '.env'), secret);
  const source = await createReadingApp({ filename: database, ...appOptions });
  const spool = openChannelSpool(spoolFile);
  try {
    const started = source.run('read').run;
    await source.idle();
    const edition = source.evidence(started.id).edition!;
    source.update({ ...source.view().latest!.articles[0]!.collectionRef, action: 'save', value: true });
    source.channels.receive('feishu', firstMessage);
    source.start();
    await source.idle();
    const waiting = source.interactions()[0]!;
    spool.own(randomUUID(), Date.now());
    spool.saveInbound({ ...route, eventRef: 'c'.repeat(64), messageRef: 'd'.repeat(64), text: `回复 ${waiting.id} 继续` });

    const writer = new DatabaseSync(database);
    let saved: Awaited<ReturnType<typeof backupDatabase>>;
    try {
      writer.exec('BEGIN IMMEDIATE');
      writer.prepare('UPDATE tasks SET enabled=0 WHERE id=?').run('reading');
      saved = await backupDatabase(database, archiveDir, [{ name: 'feishu-spool.sqlite', source: spoolFile }]);
      writer.exec('ROLLBACK');
    } finally { writer.close(); }
    expect(saved).toMatchObject({ version: 2, pendingDeliveries: 1, uncertainEffects: 0, spools: [{ name: 'feishu-spool.sqlite' }] });
    expect(readdirSync(archiveDir).sort()).toEqual(['doself.sqlite', 'feishu-spool.sqlite', 'manifest.json']);
    for (const name of readdirSync(archiveDir)) expect(readFileSync(join(archiveDir, name)).includes(secret)).toBe(false);

    const result = await restoreDatabase(archiveDir, recovered);
    const restoredApp = await createReadingApp({ filename: result.restored, ...appOptions });
    const restoredSpool = openChannelSpool(join(recovered, 'feishu-spool.sqlite'));
    try {
      expect(restoredApp.view().task.enabled).toBe(true);
      expect(restoredApp.view().latest?.hash).toBe(edition.hash);
      expect(restoredApp.view().saved).toHaveLength(1);
      expect(restoredSpool.own(randomUUID(), Date.now())).toBe(true);
      const pending = restoredSpool.inbound()[0]!;
      expect(restoredApp.channels.receive('feishu', pending).duplicate).toBe(false);
      expect(restoredApp.channels.receive('feishu', pending).duplicate).toBe(true);
      restoredApp.start();
      await restoredApp.idle();
      expect(restoredApp.evidence(waiting.runId).run.state).toBe('succeeded');
      expect(restoredApp.evidence(waiting.runId).events.filter(event => event.type === 'interaction.answered')).toHaveLength(1);
      expect(source.evidence(waiting.runId).run.state).toBe('waiting_user');
    } finally { restoredSpool.close(); await restoredApp.close(); }

    writeFileSync(join(archiveDir, 'feishu-spool.sqlite'), 'damaged');
    const invalidTarget = join(root, '不完整恢复');
    await expect(restoreDatabase(archiveDir, invalidTarget)).rejects.toThrow(/feishu-spool\.sqlite/);
    expect(existsSync(invalidTarget)).toBe(false);
    expect(source.view().latest?.hash).toBe(edition.hash);
  } finally { spool.close(); await source.close(); rmSync(root, { recursive: true, force: true }); }
});

it('T14-C01 restores older checkpoint manifests and refuses to overwrite an existing directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'doself-v1-backup-'));
  const archive = join(root, 'archive');
  const original = join(root, 'doself.sqlite');
  const app = await createReadingApp({ filename: original, ...appOptions });
  try {
    const snapshot = await backupDatabase(original, archive);
    const file = readFileSync(join(archive, 'doself.sqlite'));
    writeFileSync(join(archive, 'manifest.json'), JSON.stringify({ version: 1, database: 'doself.sqlite',
      createdAt: snapshot.createdAt, sha256: createHash('sha256').update(file).digest('hex'), bytes: file.length,
      sqliteVersion: snapshot.sqliteVersion, schemaVersion: snapshot.schemaVersion }));
    await expect(restoreDatabase(archive, root)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await restoreDatabase(archive, join(root, 'new'))).toMatchObject({ version: 1 });
  } finally { await app.close(); rmSync(root, { recursive: true, force: true }); }
});

it('T14-C02 recovers only the latest missed schedule, preserves an open reply, and fences uncertain effects', async () => {
  const root = mkdtempSync(join(tmpdir(), 'doself-restart-'));
  const filename = join(root, 'restart.sqlite');
  let now = Date.parse('2026-12-01T00:30:00Z');
  const config = { ...appOptions, filename, now: () => now, briefingHour: 9 };
  let app = await createReadingApp(config);
  try {
    app.channels.receive('feishu', firstMessage);
    app.start();
    await app.idle();
    const oldSlots = app.tasks.list().find(value => value.task.id === 'model-offers')!.recent.map(run => run.logicalSlot);
    const delivery = app.channels.claimDelivery('feishu', route.account)!;

    const stopStore = new SqliteControlStore(filename);
    let pendingEffect: string;
    let waiting: string;
    try {
      const control = new Control(stopStore, { now: () => now });
      control.createTask('fixture-recovery', { title: 'Recovery fixture', kind: 'agent', timezone: 'Asia/Singapore',
        steps: [{ id: 'model', kind: 'model', capability: 'fixture@1' }], modelBudget: 1 });
      const start = (key: string) => control.startRun({ taskId: 'fixture-recovery', principal: 'local', triggerId: 'fixture',
        cause: 'integration-test', idempotencyKey: key, hop: 0 }).run;
      waiting = start('waiting').id;
      control.report(control.claim(waiting, 'lost-worker').lease, { kind: 'wait', interactionId: 'recoverable-reply',
        principal: 'local', expiresAt: new Date(now + 5 * 86_400_000).toISOString(), continuation: 'resume-marker', choices: ['yes'] });
      pendingEffect = start('pending-effect').id;
      control.report(control.claim(pendingEffect, 'lost-worker').lease, { kind: 'model_requested', profile: 'fixture', effectId: 'paid-effect' });
    } finally { stopStore.close(); }
    await app.close();
    now += 3 * 86_400_000 + 60 * 60_000;
    app = await createReadingApp(config);
    app.start();
    app.start();
    await app.idle();
    const recent = app.tasks.list().find(value => value.task.id === 'model-offers')!.recent;
    expect(recent.filter(run => !oldSlots.includes(run.logicalSlot)).map(run => run.logicalSlot)).toEqual(['2026-12-04']);
    expect(app.evidence(pendingEffect).run).toMatchObject({ state: 'waiting_user', reason: 'RECONCILIATION_REQUIRED', modelCalls: 1 });
    expect(app.channels.status().deliveries.find(entry => entry.id === delivery.id)).toMatchObject({ state: 'unknown', attempt: 1 });
    expect(app.channels.claimDelivery('feishu', route.account)).toBeUndefined();
    expect(app.respond('recoverable-reply', { responseId: 'after-restart', value: 'yes' })).toMatchObject({ runId: waiting, duplicate: false });
    expect(app.evidence(waiting).events.filter(event => event.type === 'interaction.answered')).toHaveLength(1);
  } finally { await app.close(); rmSync(root, { recursive: true, force: true }); }
});
