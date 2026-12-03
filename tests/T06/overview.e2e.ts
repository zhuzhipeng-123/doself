import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import { serveReading } from '../../src/adapters/http/reading/server.js';
import { studioModelSchema } from '../../src/adapters/models/openai-chat.js';
import type { WorkspaceOverview } from '../../src/contracts/overview.js';

test('T06 configures the homepage on its own page and keeps previous layouts and routes accessible', async ({ page }, info) => {
  const directory = await mkdtemp(join(tmpdir(), 'doself-overview-'));
  const oldDsh = process.env.DOSELF_DSH_DIR;
  const dsh = join(directory, 'dsh');
  await mkdir(dsh);
  await writeFile(join(dsh, 'package.json'), '{"version":"0.1.0-rc.6"}');
  const key = 'test-inbound-bridge-only'.padEnd(32, 'a');
  let app: Awaited<ReturnType<typeof createReadingApp>> | undefined;
  let server: Awaited<ReturnType<typeof serveReading>> | undefined;
  try {
    process.env.DOSELF_DSH_DIR = dsh;
    const model = studioModelSchema.parse({ provider: 'Agnes AI', model: 'fake', credentialEnv: 'DOSELF_TEST_OVERVIEW_AGNES_MISSING',
      endpoint: 'https://overview-fixture.invalid/v1/chat/completions', budgetId: 'dashboard-fixture', authorizedTotalUnits: 1200,
      guaranteedMaxUnits: 1000, maxOutputTokens: 100, authorizedToSendStudioRequests: true, harness: 'dsh' });
    app = await createReadingApp({ filename: join(directory, 'trial.sqlite'), lockDigest: 'overview-fixture', studioModel: model,
      sources: [{ id: 'overview-feed', name: '演示信源', url: 'https://feed-fixture.invalid' }],
      collect: async () => ({ status: 'empty', items: [], hash: 'empty', httpStatus: 200, exitCode: 0, error: null }) });
    const run = app.run('overview-reading').run;
    await app.idle();
    server = await serveReading(app, { port: 0, webRoot: resolve('dist/web'), channelKeys: { feishu: key } });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
    const origin = `http://127.0.0.1:${address.port}`;

    await page.goto(origin);
    await expect(page.getByRole('heading', { level: 1, name: '工作台' })).toBeVisible();
    const cards = page.getByRole('region', { name: '已固定的卡片' });
    await expect(cards.getByRole('heading')).toHaveText(['阅读收藏', '免费模型活动']);
    await expect(page.getByRole('heading', { name: '运行记录' })).toHaveCount(0);
    await expect(page.getByText(run.id)).toHaveCount(0);
    const integrations = page.getByRole('region', { name: '接入状态' });
    await expect(integrations.getByText('桥接离线')).toHaveCount(2);
    await expect(integrations.getByText('已装并选用')).toBeVisible();
    await expect(integrations.getByText('缺少凭证')).toBeVisible();
    const runtime = await page.request.post(origin + '/api/v1/channels/feishu/runtime', {
      headers: { Authorization: `Bearer ${key}` },
      data: { route: { channel: 'feishu', account: 'a'.repeat(64), conversation: 'b'.repeat(64), principal: 'local' },
        sessionRef: crypto.randomUUID(), state: 'ready', adapterVersion: '1.77.0' },
    });
    expect(runtime.status()).toBe(200);
    await expect(integrations.getByText('桥接就绪')).toBeVisible();
    await expect(integrations.getByText('桥接离线')).toHaveCount(1);
    const overview: WorkspaceOverview = await (await page.request.get(origin + '/api/v1/overview')).json();
    expect(overview.recent[0]).toMatchObject({ id: run.id, taskId: 'reading' });
    expect(JSON.stringify(overview)).not.toMatch(/overview-fixture.invalid|DOSELF_TEST_OVERVIEW|aaaaaaaaaaaaaaa/);
    await page.screenshot({ path: info.outputPath('workbench-desktop.png') });

    const navigation = page.getByRole('navigation', { name: '工作区导航' });
    await expect(navigation.getByRole('link')).toHaveText(['工作台', '任务', '收件箱', '工坊', '设置']);
    await page.evaluate(() => localStorage.setItem('doself.workspace-layout.v1',
      JSON.stringify({ tasks: ['model-offers', 'reading'], integrations: true })));
    await page.reload();
    await expect(cards.getByRole('heading')).toHaveText(['免费模型活动', '阅读收藏']);
    await page.getByRole('link', { name: '首页配置', exact: true }).click();
    await expect(page).toHaveURL(origin + '/?view=settings');
    await expect(page.getByRole('heading', { name: '首页配置', level: 1 })).toBeVisible();
    const editor = page.getByRole('region', { name: '任务卡片' });
    const optional = page.getByRole('region', { name: '工具和状态' });
    await optional.getByRole('checkbox', { name: '显示接入状态' }).uncheck();
    await optional.getByRole('checkbox', { name: 'DSH 工作区' }).check();
    await editor.getByRole('checkbox', { name: '免费模型活动', exact: true }).uncheck();
    await editor.getByRole('checkbox', { name: '工坊候选生成', exact: true }).check();
    await editor.getByRole('button', { name: '上移 工坊候选生成' }).click();
    await page.getByRole('button', { name: '保存布局' }).click();
    await expect(page.getByText('已保存首页配置。')).toBeVisible();
    await page.screenshot({ path: info.outputPath('workbench-settings.png') });
    await page.getByRole('link', { name: '返回工作台', exact: true }).click();
    await expect(cards.getByRole('heading')).toHaveText(['工坊候选生成', '阅读收藏', 'DSH 工作区']);
    await expect(integrations).toHaveCount(0);
    await page.reload();
    await expect(cards.getByRole('heading')).toHaveText(['工坊候选生成', '阅读收藏', 'DSH 工作区']);
    await expect(integrations).toHaveCount(0);

    await navigation.getByRole('link', { name: '任务', exact: true }).click();
    await page.getByRole('navigation', { name: '任务导航' }).getByRole('link', { name: '运行记录', exact: true }).click();
    await page.getByRole('button', { name: /^阅读收藏/ }).click();
    await expect(page.getByText(run.id)).toBeVisible();
    await navigation.getByRole('link', { name: '任务', exact: true }).click();
    const reading = page.locator('#task-reading');
    await reading.getByRole('button', { name: '模型设置' }).click();
    await expect(reading.getByText('此任务当前是确定性流程', { exact: false })).toBeVisible();
    await reading.getByRole('checkbox', { name: /Agnes AI/ }).uncheck();
    await reading.getByLabel('首选模型').selectOption('deepseek:');
    await reading.getByRole('button', { name: '保存模型设置' }).click();
    await expect(reading.getByText('已保存模型设置。')).toBeVisible();
    expect(await (await page.request.get(origin + '/api/v1/tasks/reading/models')).json())
      .toMatchObject({ allowed: ['deepseek'], preferred: 'deepseek', revision: 1 });
    await page.getByRole('link', { name: '打开阅读收藏', exact: true }).click();
    await expect(page).toHaveURL(origin + '/reading');
    await expect(page.getByRole('heading', { level: 1, name: '阅读收藏' })).toBeVisible();
    await page.getByRole('link', { name: 'DoSelf' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '工作台' })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole('heading', { level: 1, name: '工作台' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('workbench-mobile.png') });
    await navigation.getByRole('link', { name: '设置', exact: true }).click();
    await expect(page.getByRole('heading', { name: '首页配置', level: 1 })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('workbench-settings-mobile.png') });

    const initial = Promise.withResolvers<void>();
    let requests = 0;
    await page.route('**/api/v1/overview', async route => {
      if (++requests !== 1) return route.continue();
      await initial.promise;
      await route.fulfill({ status: 503, json: { sanitizedMessage: '任务暂时无法读取。' } });
    });
    await page.goto(origin + '/?view=settings', { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('正在读取任务…')).toBeVisible();
    initial.resolve();
    await expect(page.getByRole('alert')).toContainText('任务暂时无法读取');
    await page.getByRole('button', { name: '重新读取', exact: true }).click();
    await expect(editor.getByRole('checkbox', { name: '阅读收藏', exact: true })).toBeChecked();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await editor.getByRole('checkbox', { name: '阅读收藏', exact: true }).uncheck();
    await editor.getByRole('checkbox', { name: '工坊候选生成', exact: true }).uncheck();
    await optional.getByRole('checkbox', { name: 'DSH 工作区' }).uncheck();
    await page.getByRole('button', { name: '保存布局' }).click();
    await page.getByRole('link', { name: '返回工作台', exact: true }).click();
    await expect(page.getByText('工作台还没有卡片', { exact: false })).toBeVisible();
    await expect(page.getByRole('link', { name: '首页配置', exact: true })).toBeVisible();

    await navigation.getByRole('link', { name: '任务', exact: true }).click();
    await page.locator('#task-model-offers').getByRole('link', { name: '打开免费活动' }).click();
    await page.getByRole('button', { name: '生成一期' }).click();
    await expect(page.getByRole('alert')).toContainText('缺少免费活动来源');
    await expect(page.getByRole('button', { name: '查看本次运行证据' })).toBeVisible();
  } finally {
    if (oldDsh === undefined) delete process.env.DOSELF_DSH_DIR;
    else process.env.DOSELF_DSH_DIR = oldDsh;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>(done => server!.close(() => done()));
    }
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
