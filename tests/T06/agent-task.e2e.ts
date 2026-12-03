import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { serveReading } from '../../src/adapters/http/reading/server.js';
import { agentModelSchema } from '../../src/adapters/models/openai-chat.js';
import { createReadingApp } from '../../src/bootstrap/reading.js';

test('T06 creates and revises an Agent task and preserves feedback on its run after refresh', async ({ page }, info) => {
  const directory = await mkdtemp(join(tmpdir(), 'doself-agent-edge-'));
  const taskId = 'sample-agent';
  const config = agentModelSchema.parse({ connection: { provider: 'local-fixture', model: 'sample',
    credentialEnv: 'DOSELF_TEST_AGENT_KEY', endpoint: 'https://agent-edge-fixture.invalid/chat', budgetId: 'agent-edge',
    authorizedTotalUnits: 3000, guaranteedMaxUnits: 1000, maxOutputTokens: 100 }, authorizedTaskIds: [taskId] });
  const original = globalThis.fetch;
  const previousKey = process.env[config.connection.credentialEnv];
  let calls = 0;
  process.env[config.connection.credentialEnv] = 'loopback-fixture-only';
  globalThis.fetch = async (input, init) => {
    if (input !== config.connection.endpoint) return original(input, init);
    calls++;
    expect(JSON.parse(String(init?.body)).messages[0].content).toContain('对示例文字提取三个要点');
    return Response.json({ model: config.connection.model, id: 'sample-receipt',
      choices: [{ message: { content: JSON.stringify({ answer: '示例回复 · 要点一、二、三' }) } }] });
  };
  let app: Awaited<ReturnType<typeof createReadingApp>> | undefined;
  let server: Awaited<ReturnType<typeof serveReading>> | undefined;
  try {
    app = await createReadingApp({ filename: join(directory, 'agent.sqlite'), agentModel: config });
    server = await serveReading(app, { port: 0, webRoot: resolve('dist/web') });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
    const reading = `http://127.0.0.1:${address.port}/reading`;
    await page.goto(reading + '?view=tasks');
    await page.getByRole('button', { name: '新建 Agent 任务' }).click();
    await page.getByLabel('任务编号').fill(taskId);
    await page.getByLabel('任务名称').fill('提炼示例文字');
    await page.getByLabel('任务指令').fill('对示例文字提取三个要点');
    await page.getByRole('button', { name: '保存 Agent 任务' }).click();
    const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: '提炼示例文字' }) });
    await expect(card.getByText('修订 1')).toBeVisible();
    await card.getByRole('button', { name: '运行', exact: true }).click();
    await expect(page.getByText('示例回复 · 要点一、二、三')).toBeVisible();
    await page.getByText('运行反馈', { exact: true }).click();
    await page.getByLabel('反馈类型').selectOption('correction');
    await page.getByLabel('备注（可选）').fill('补充一个例子');
    await page.getByRole('button', { name: '保存反馈' }).click();
    await expect(page.getByText('已保存 · 需要纠正')).toBeVisible();
    const evidenceLink = page.url();
    const runId = new URL(evidenceLink).searchParams.get('run')!;
    const feedback = app.evidence(runId).feedback;
    expect(feedback).toMatchObject({ kind: 'correction', note: '补充一个例子', taskId, revision: 1 });

    await page.reload();
    await expect(page.getByText('示例回复 · 要点一、二、三')).toBeVisible();
    await page.getByText('运行反馈 · 需要纠正', { exact: true }).click();
    await expect(page.getByText('补充一个例子', { exact: true })).toBeVisible();
    await info.attach('agent-evidence', { body: JSON.stringify({ runId, feedbackId: feedback?.id,
      terminalEvent: feedback?.evidenceRef }), contentType: 'application/json' });
    await page.getByRole('link', { name: '任务', exact: true }).click();
    await card.getByRole('button', { name: '编辑任务' }).click();
    await page.getByLabel('任务指令').fill('换成一句短摘要');
    await page.getByRole('button', { name: '保存 Agent 任务' }).click();
    await expect(card.getByText('修订 2')).toBeVisible();
    await page.goto(evidenceLink);
    await expect(page.getByText('运行配置 · 修订 1')).toBeVisible();
    expect(calls).toBe(1);
  } finally {
    globalThis.fetch = original;
    if (previousKey === undefined) delete process.env[config.connection.credentialEnv];
    else process.env[config.connection.credentialEnv] = previousKey;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>(done => server!.close(() => done()));
    }
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
