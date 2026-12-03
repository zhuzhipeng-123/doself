import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import { serveReading } from '../../src/adapters/http/reading/server.js';
import { Control } from '../../src/control/index.js';
import { Kernel } from '../../src/kernel/index.js';
import type { Plugin } from '../../src/contracts/index.js';
import type { StartRun } from '../../src/contracts/control.js';
import type { LocalTaskModule } from '../../src/contracts/tasks.js';

it('T15-C01 A–E keeps one business slot across timer and planner replacement', async () => {
  const store = new SqliteControlStore(':memory:');
  const control = new Control(store);
  const kernel = new Kernel();
  const manifest = { id: 'planner', version: '1.0.0', apiMajor: 1, entry: 'fixture', provides: ['plan@1'],
    requires: [], grants: [], ownedResources: ['subscription'] };
  const disposals: string[] = [];
  const planner = (version: string): Plugin => ({
    manifest: { ...manifest, version },
    activate(scope) {
      scope.provide('plan@1', input => control.startRun({ ...(input as StartRun), triggerId: 'planner' }));
      scope.own(() => { disposals.push(version); });
    },
  });
  const scheduled = (taskId: string, slot: string): StartRun => ({ taskId, logicalSlot: slot, cause: 'schedule',
    triggerId: 'timer', principal: 'local', idempotencyKey: `${taskId}-${slot}`, hop: 0 });
  try {
    for (const id of ['daily-news', 'model-offers']) control.createTask(id, { title: id, kind: 'automation',
      timezone: 'Asia/Singapore', steps: [{ id: 'run', kind: 'deterministic', capability: 'fixture@1' }], modelBudget: 0 });
    const news = scheduled('daily-news', 'date-1');
    const offers = scheduled('model-offers', 'date-1');
    const fromTimer = control.startRun(news).run;
    expect(control.startRun(offers).run.id).not.toBe(fromTimer.id);
    await kernel.enable([planner('1.0.0')]);
    const binding = kernel.bind(['plan@1']);
    const fromPlanner = await binding.call('plan@1', news) as ReturnType<Control['startRun']>;
    expect(fromPlanner.run.id).toBe(fromTimer.id);
    expect(control.runs(news.taskId)).toHaveLength(1);
    await binding.release();
    await kernel.disable('planner');
    expect(disposals).toEqual(['1.0.0']);
    const next = scheduled('daily-news', 'date-2');
    expect(control.startRun(next).run.id).not.toBe(fromTimer.id);
    await kernel.enable([planner('2.0.0')]);
    const replacement = kernel.bind(['plan@1']);
    const observed = await replacement.call('plan@1', next) as ReturnType<Control['startRun']>;
    expect(observed.run.id).toBe(control.startRun(next).run.id);
    await replacement.release();
    expect(control.runs(news.taskId)).toHaveLength(2);
  } finally {
    try { await kernel.disable('planner'); } finally { store.close(); }
  }
});

it('T15-C01 shares durable scheduled slots with a restricted planner at the application HTTP entry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-app-planner-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>HTTP fixture</title>');
  const ids = ['schedule-first', 'schedule-second'];
  const keys = ['a'.repeat(32), 'b'.repeat(32)];
  let now = Date.parse('2026-12-02T01:00:00Z');
  let active: Awaited<ReturnType<typeof open>> | undefined;
  function module(version: string): LocalTaskModule {
    return { plugin: { manifest: { id: 'scheduled-fixture', version, apiMajor: 1, entry: 'test',
      provides: ['scheduled-fixture@1'], requires: [], grants: [], ownedResources: [] },
    activate(scope) { scope.provide('scheduled-fixture@1', () => version); } },
    tasks: ids.map(id => ({ id, spec: { title: id, kind: 'automation', timezone: 'Asia/Singapore', modelBudget: 0,
      steps: [{ id: 'collect', capability: 'scheduled-fixture@1', kind: 'deterministic' }] },
    input: 'private-module-fixture', daily: { hour: 9, minute: 0 } })) };
  }
  async function open(version: string, key?: string) {
    const app = await createReadingApp({ filename: join(dir, 'fixture.sqlite'), now: () => now,
      localTasks: [module(version)], lockDigest: 'planner-fixture' });
    const server = await serveReading(app, { port: 0, webRoot: dir,
      planner: key ? { id: `planner-${key[0]}`, key, taskIds: [ids[0]!] } : undefined });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
    const origin = `http://127.0.0.1:${address.port}`;
    const scope = '/api/v1/planner/tasks';
    return { app,
      list: (token: string) => fetch(origin + scope, { headers: { Authorization: `Bearer ${token}` } }),
      request: (id: string, token: string, slot: string, requestId: string, expectedRevision = 1) =>
        fetch(`${origin}${scope}/${id}/runs`, { method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedRevision, slot, requestId }) }),
      async close() {
        server.closeAllConnections();
        await new Promise<void>(done => server.close(() => done()));
        await app.close();
      },
    };
  }
  try {
    active = await open('1.0.0', keys[0]);
    const list = await active.list(keys[0]!);
    expect(list.status).toBe(200);
    expect((await list.json()).items).toMatchObject([{ taskId: ids[0], revision: 1, slot: '2026-12-02' }]);
    expect((await active.request(ids[1]!, keys[0]!, '2026-12-02', 'wrong-target')).status).toBe(403);
    expect((await active.request(ids[0]!, keys[0]!, '2026-12-03', 'future-slot')).status).toBe(409);
    const first = await active.request(ids[0]!, keys[0]!, '2026-12-02', 'claim-slot');
    expect(first.status).toBe(202);
    const result = await first.json();
    expect(result).toMatchObject({ disposition: 'accepted', run: { taskId: ids[0], logicalSlot: '2026-12-02' } });
    expect(JSON.stringify(result)).not.toContain('private-module-fixture');
    active.app.start();
    active.app.start();
    await active.app.idle();
    const previous = active.app.evidence(result.run.id);
    expect(previous.events[0]?.data.cause).toBe('planner');
    expect(previous.events.at(-1)?.data).toMatchObject({ result: '1.0.0', modelCalls: 0 });
    for (const id of ids) expect(active.app.tasks.list().find(item => item.task.id === id)?.recent).toHaveLength(1);
    expect(await (await active.request(ids[0]!, keys[0]!, '2026-12-02', 'claim-slot')).json())
      .toMatchObject({ disposition: 'duplicate', run: { id: result.run.id } });

    await active.close();
    active = undefined;
    now += 86_400_000;
    active = await open('1.0.0');
    expect((await active.list(keys[0]!)).status).toBe(403);
    active.app.start();
    await active.app.idle();
    expect(active.app.evidence(result.run.id)).toEqual(previous);
    for (const id of ids) expect(active.app.tasks.list().find(item => item.task.id === id)?.recent).toHaveLength(2);

    await active.close();
    active = undefined;
    now += 86_400_000;
    active = await open('2.0.0', keys[1]);
    active.app.start();
    await active.app.idle();
    expect((await active.list(keys[0]!)).status).toBe(403);
    expect((await active.request(ids[0]!, keys[1]!, '2026-12-04', 'stale')).status).toBe(409);
    const recent = active.app.tasks.list().find(item => item.task.id === ids[0])!.recent;
    const replacement = await active.request(ids[0]!, keys[1]!, '2026-12-04', 'new-intent', 2);
    expect(await replacement.json()).toMatchObject({ disposition: 'duplicate', run: { id: recent[0]?.id, revision: 2 } });
    expect(recent.map(run => run.logicalSlot)).toEqual(['2026-12-04', '2026-12-03', '2026-12-02']);
    expect(active.app.evidence(recent[0]!.id).events[0]?.data.cause).toBe('schedule');
    expect(active.app.evidence(recent[0]!.id).events.at(-1)?.data.result).toBe('2.0.0');
    expect(active.app.evidence(result.run.id)).toEqual(previous);
  } finally {
    await active?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('T15-C02 G accepts and deduplicates a third channel without branching the question workflow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-third-channel-'));
  const app = await createReadingApp({ filename: join(dir, 'test.sqlite') });
  const route = { channel: 'telegram', account: 'a'.repeat(64), conversation: 'b'.repeat(64), principal: 'local' };
  try {
    const start = { ...route, eventRef: 'c'.repeat(64), messageRef: 'd'.repeat(64), text: '演示' };
    expect(app.channels.receive(route.channel, start).duplicate).toBe(false);
    expect(app.channels.receive(route.channel, { ...start, eventRef: 'e'.repeat(64) }).duplicate).toBe(true);
    app.start();
    await app.idle();
    const question = app.interactions().find(item => item.prompt?.startsWith('核对'))!;
    expect(question.input?.kind).toBe('single');
    const delivery = app.channels.claimDelivery(route.channel, route.account)!;
    expect(delivery.payload).toMatchObject({ route, text: expect.stringContaining(question.id) });
    app.channels.settleDelivery(route.channel, delivery.id, { account: route.account, claimRef: delivery.claimRef!,
      result: { state: 'accepted', receipt: 'f'.repeat(64) } });
    const answer = { ...route, eventRef: '1'.repeat(64), messageRef: '2'.repeat(64), text: `回复 ${question.id} 继续` };
    app.channels.receive(route.channel, answer);
    app.channels.receive(route.channel, answer);
    app.start();
    await app.idle();
    const result = app.evidence(question.runId);
    expect(result.run.state).toBe('succeeded');
    expect(result.events.filter(event => event.type === 'interaction.answered')).toHaveLength(1);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
