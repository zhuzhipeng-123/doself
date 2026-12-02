import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import { Control } from '../../src/control/index.js';
import { Kernel } from '../../src/kernel/index.js';
import type { Plugin } from '../../src/contracts/index.js';
import type { StartRun } from '../../src/contracts/control.js';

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
