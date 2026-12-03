import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { Control } from '../../src/control/index.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { service } from '../fixtures/reading-service.js';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import { serveReading } from '../../src/adapters/http/reading/server.js';
import type { FeedResult } from '../../src/contracts/reading.js';

test('T06-C02 separates the configured workflow from an Agent claim and tool evidence', async ({ page }) => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-run-trace-'));
  const store = new SqliteControlStore(join(dir, 'test.sqlite'));
  try {
    const control = new Control(store);
    control.createTask('reading', { title: 'Trace fixture', kind: 'automation', timezone: 'Asia/Singapore', modelBudget: 0,
      steps: [{ id: 'skill', kind: 'deterministic', capability: 'fixture-skill@1' },
        { id: 'cli', kind: 'deterministic', capability: 'fixture-cli@1' }] });
    const { run } = control.startRun({ taskId: 'reading', triggerId: 'fixture', cause: 'test', principal: 'local',
      idempotencyKey: 'trace', hop: 0 });
    const started = control.claim(run.id, 'trace-fixture').lease;
    const claim = control.report(started, { kind: 'event', type: 'skill.loaded', origin: 'agent_report',
      data: { capabilityId: 'fixture-skill@1', claim: 'loaded' } }).lease;
    const check = control.report(claim, { kind: 'event', type: 'tool.exited', origin: 'process', evidenceRef: 'process-fixture',
      data: { capabilityId: 'fixture-cli@1', exitCode: 2 } }).lease;
    control.report(check, { kind: 'failed', code: 'TRANSIENT', retryable: false });
  } finally {
    store.close();
  }

  const app = await service(dir);
  try {
    await page.goto(app.endpoint + '?view=runs');
    await page.getByRole('button', { name: /修订 1/ }).click();
    await page.getByText('运行配置 · 修订 1').click();
    await expect(page.getByText(/fixture-skill@1.*实际使用未知/)).toBeVisible();
    await expect(page.getByText(/fixture-cli@1.*有执行记录/)).toBeVisible();
    await page.getByText(/^实际轨迹与自述/).click();
    await expect(page.getByText(/Agent 自述.*skill.loaded/)).toBeVisible();
    await expect(page.getByText(/本机进程.*tool.exited/)).toBeVisible();
    await expect(page.getByText('process-fixture', { exact: true })).toBeVisible();
    await expect(page.getByText(/"exitCode": 2/)).toBeVisible();
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T06-C03 keeps concurrent tasks isolated when an observer throws and the owner cancels one', async ({ page }) => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-concurrent-trace-'));
  const first = Promise.withResolvers<FeedResult>();
  const second = Promise.withResolvers<FeedResult>();
  const result: FeedResult = { status: 'empty', httpStatus: 200, items: [], hash: 'empty', exitCode: 0, error: null };
  let calls = 0;
  const app = await createReadingApp({ filename: join(dir, 'test.sqlite'),
    sources: [{ id: 'fixture', name: 'Fixture', url: 'https://example.com/rss' }],
    collect: () => ++calls === 1 ? first.promise : second.promise,
    observer(event) { if (event.type === 'run.claimed') throw new Error('fixture export failed'); },
  });
  const server = await serveReading(app, { port: 0, webRoot: resolve('dist/web') });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
  try {
    const reading = app.run('reading-fixture').run;
    const check = app.checkCapability('fetch-feed@1', 'check-fixture').run;
    expect(calls).toBe(2);
    await page.goto(`http://127.0.0.1:${address.port}/reading?view=capabilities`);
    await page.getByRole('button', { name: /^检查证据/ }).click();
    await expect(page.getByText(check.id, { exact: true })).toBeVisible();
    await page.getByText('运行配置 · 修订 1').click();
    await expect(page.getByText('采集能力检查', { exact: true })).toBeVisible();
    await expect(page.getByText('本机观测器失败')).toBeVisible();
    await page.getByRole('button', { name: /修订 1.*采集中/ }).click();
    await expect(page.getByText(reading.id, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '取消运行' }).click();
    await expect(page.getByText('正在取消')).toBeVisible();
    first.resolve(result);
    second.resolve(result);
    await expect(page.locator('.evidence').getByText('已取消', { exact: true })).toBeVisible();
    await expect(page.getByText(check.id, { exact: true })).toHaveCount(0);
    await page.getByRole('navigation', { name: '工作区导航' }).getByRole('link', { name: '设置', exact: true }).click();
    await page.getByRole('navigation', { name: '设置导航' }).getByRole('link', { name: '能力', exact: true }).click();
    await page.getByRole('button', { name: '检查证据 · 已完成' }).click();
    await expect(page.getByText(check.id, { exact: true })).toBeVisible();
    expect(app.evidence(reading.id)).toMatchObject({ run: { state: 'cancelled' }, edition: null, observerFailures: 2 });
    expect(app.evidence(check.id)).toMatchObject({ run: { state: 'succeeded' }, observerFailures: 2 });
  } finally {
    first.resolve(result);
    second.resolve(result);
    server.closeAllConnections();
    await new Promise<void>(ready => server.close(() => ready()));
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
