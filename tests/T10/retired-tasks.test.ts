import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { serveReading } from '../../src/adapters/http/reading/server.js';
import { sqliteBriefings } from '../../src/adapters/storage/briefings.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import { newsEditorTaskId, newsTaskId, offersTaskId } from '../../src/contracts/briefing.js';
import type { NewsIssue } from '../../src/contracts/briefing.js';
import { Control } from '../../src/control/index.js';

it('T10 scope change retires old tasks and pending deliveries while preserving recorded issues', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'doself-retired-tasks-'));
  const filename = join(directory, 'upgrade.sqlite');
  const instant = '2026-12-01T02:00:00.000Z';
  const now = () => Date.parse(instant);
  const custom = 'rss-previous-config';
  const retired = [newsTaskId, newsEditorTaskId, custom];
  const route = { channel: 'feishu', account: 'a'.repeat(64), conversation: 'b'.repeat(64), principal: 'local' } as const;
  const store = new SqliteControlStore(filename);
  const control = new Control(store, { now });
  const start = (taskId: string, idempotencyKey: string) => control.startRun({ taskId, idempotencyKey, triggerId: 'web',
    principal: 'local', cause: 'manual', hop: 0 }).run;
  const queued = new Map<string, string>();
  let issue: NewsIssue;
  let customIssue: NewsIssue;
  try {
    const briefings = sqliteBriefings(store.db, work => store.transaction(work));
    for (const taskId of retired) {
      control.createTask(taskId, { title: taskId, kind: 'automation', timezone: 'Asia/Singapore', modelBudget: 0,
        steps: [{ id: 'fetch', kind: 'deterministic', capability: 'fetch-feed@1' }] });
      queued.set(taskId, start(taskId, taskId).id);
    }
    function finish(taskId: string): NewsIssue {
      const completed = start(taskId, `completed-${taskId}`);
      const recorded: NewsIssue = { kind: 'news', id: randomUUID(), runId: completed.id, issueDate: '2026-12-01',
        createdAt: instant, revision: 1, items: [], sources: [], explorationShortfall: 0, ...(taskId !== newsTaskId && { taskId }) };
      control.report(control.claim(completed.id, 'old-worker').lease, { kind: 'succeeded' }, () => {
        briefings.save(recorded);
        return { artifactId: recorded.id };
      }, { id: randomUUID(), payload: { route, text: 'Old notification', deliveryClass: 'proactive' } });
      return recorded;
    }
    issue = finish(newsTaskId);
    customIssue = finish(custom);
  } finally { store.close(); }

  const app = await createReadingApp({ filename, lockDigest: 'fixture', now, briefingHour: 9, offers: {
    officialDomains: { fixture: ['provider.example'] }, minimumByUnit: {}, claims: [{
      provider: 'fixture', campaignId: 'continuing-campaign', round: 'first', title: 'Configured offers fixture',
      officialUrl: 'https://provider.example/offers', verifiedAt: instant, endsAt: '2026-12-08T02:00:00.000Z',
      models: [], offerType: 'credit', unit: 'credits', amount: 10, eligibility: 'public', terms: 'Synthetic case', requiresPayment: false,
    }],
  } });
  const server = await serveReading(app, { port: 0, webRoot: resolve('web/reading') });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
    const origin = `http://127.0.0.1:${address.port}`;
    const post = (path: string, body = {}) => fetch(`${origin}${path}`, { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify(body) });
    app.channels.receive('feishu', { ...route, eventRef: 'c'.repeat(64), messageRef: 'd'.repeat(64), text: '生成日报' });
    app.start();
    await app.idle();

    expect(app.tasks.list().map(entry => entry.task.id)).toEqual(expect.arrayContaining(['reading', offersTaskId]));
    expect(app.tasks.list().some(entry => retired.includes(entry.task.id))).toBe(false);
    expect(app.tasks.list().find(entry => entry.task.id === offersTaskId)?.recent[0]?.state).toBe('succeeded');
    expect((await post('/api/v1/tasks')).status).toBe(404);
    expect((await post('/api/v1/briefings/news/runs')).status).toBe(404);
    expect((await fetch(`${origin}/api/v1/evolution`)).status).toBe(404);
    for (const [id, runId] of queued) {
      expect((await post(`/api/v1/tasks/${id}/runs`)).status).toBe(403);
      expect((await post(`/api/v1/tasks/${id}/enabled`, { enabled: true })).status).toBe(403);
      expect(app.evidence(runId).run).toMatchObject({ state: 'queued', attempt: 0 });
    }

    const check = new SqliteControlStore(filename);
    try {
      for (const id of retired) expect(check.task(id)?.enabled).toBe(false);
      expect(check.runs(newsTaskId)).toHaveLength(2);
      expect(check.runs(newsEditorTaskId)).toHaveLength(1);
      expect(check.runs(custom)).toHaveLength(2);
    } finally { check.close(); }
    expect(app.channels.status().commands[0]?.state).toBe('rejected');
    expect(app.channels.status().deliveries).toHaveLength(2);
    expect(app.channels.claimDelivery('feishu', route.account)).toBeUndefined();
    expect(await (await fetch(`${origin}/api/v1/briefings/news`)).json()).toMatchObject({ items: [issue] });
    expect(app.evidence(customIssue.runId).briefing).toEqual(customIssue);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
