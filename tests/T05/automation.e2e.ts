import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { ReadingHttpPort } from '../../src/contracts/reading.js';
import type { StudioAutomationChange, StudioRelease, StudioSession } from '../../src/contracts/studio.js';
import type { TaskSummary } from '../../src/contracts/tasks.js';
import { runCli } from '../../src/bootstrap/cli.js';
import { service } from '../fixtures/reading-service.js';

type Evidence = ReturnType<ReadingHttpPort['evidence']>;
const digest = /^[a-f0-9]{64}$/;

test('T05-C02/C05 local automation draft is reviewed, published, run in Windows isolation and withdrawn', async ({ page }, info) => {
  test.skip(process.env.DOSELF_NATIVE_SANDBOX_TEST !== '1', 'Opt in to the native Windows AppContainer launcher');
  expect(process.platform).toBe('win32');
  expect(process.env.DOSELF_SANDBOX_LAUNCHER).toBeTruthy();
  expect(process.env.DOSELF_SANDBOX_EVIDENCE_FILE).toBeTruthy();
  const directory = await mkdtemp(join(tmpdir(), 'doself-automation-edge-'));
  let app: Awaited<ReturnType<typeof service>> | undefined;
  const taskId = 'fixture-review-filter';
  const title = '本机筛选待审条目';
  try {
    app = await service(directory);
    let origin = new URL(app.endpoint).origin;
    const endpoint = (path: string) => new URL(path, origin).href;
    const readRun = async (id: string): Promise<Evidence> => {
      const response = await page.request.get(endpoint(`/api/v1/runs/${id}`));
      expect(response.status()).toBe(200);
      return response.json();
    };
    const taskList = async (): Promise<TaskSummary[]> => {
      const response = await page.request.get(endpoint('/api/v1/tasks'));
      expect(response.status()).toBe(200);
      return (await response.json()).items;
    };
    const post = (path: string) => page.waitForResponse(response =>
      response.request().method() === 'POST' && response.url() === endpoint(path));
    const before = await taskList();
    const unrelated = before.find(item => item.task.id === 'reading')!;
    await page.goto(app.endpoint + '?view=studio');
    await page.getByRole('button', { name: '新建自动化' }).click();
    await page.getByLabel('任务名称').fill(title);
    await page.getByLabel('任务标识').fill(taskId);
    const [created] = await Promise.all([post('/api/v1/studio/drafts'), page.getByRole('button', { name: '创建草案' }).click()]);
    expect(created.status()).toBe(201);
    const draft: StudioSession = await created.json();
    expect(draft.target).toMatchObject({ taskId, title, baseRevision: 0, kind: 'automation' });
    await expect(page.getByRole('heading', { name: `正在新建 · ${title}` })).toBeVisible();
    const query = page.getByRole('textbox', { name: '修改请求' });
    await query.fill(`@${taskId}`);
    await expect(page.getByText('没有匹配的任务', { exact: true })).toBeVisible();
    await query.press('Escape');
    expect((await taskList()).some(item => item.task.id === taskId)).toBe(false);

    await page.getByLabel('输入记录（JSON）').fill(JSON.stringify([
      { title: '待审报告', reviewed: false, position: 1 },
      { title: '已审报告', reviewed: true, position: 2 },
      { title: '待审说明', reviewed: false, position: 3 },
    ]));
    await page.getByRole('group', { name: '步骤 1' }).getByLabel('操作').selectOption({ label: '按值过滤' });
    await page.getByLabel('字段', { exact: true }).fill('reviewed');
    await page.getByLabel('匹配值（JSON）').fill('false');
    await page.getByRole('button', { name: '添加步骤' }).click();
    await page.getByRole('group', { name: '步骤 2' }).getByLabel('操作').selectOption({ label: '选取字段' });
    await page.getByLabel('字段列表（逗号分隔）').fill('title');
    const candidates = `/api/v1/studio/sessions/${draft.id}/candidates`;
    const [assessed] = await Promise.all([post(candidates), page.getByRole('button', { name: '评测候选' }).click()]);
    expect(assessed.status(), await assessed.text()).toBe(201);
    const candidate: StudioAutomationChange = await assessed.json();
    expect(candidate).toMatchObject({ taskId, baseRevision: 0, digest: expect.stringMatching(digest),
      isolation: { developmentRef: expect.stringMatching(digest), evaluationRef: expect.stringMatching(digest) },
      evaluation: { passed: true, ref: expect.stringMatching(digest), cases: expect.arrayContaining([
        expect.objectContaining({ name: '本任务记录', passed: true, proposed: ['item', 'item'] }),
      ]) },
    });
    await expect(page.getByText('评测通过 · 待批准', { exact: true })).toBeVisible();
    await page.getByText('查看计划差异和评测', { exact: true }).click();
    await expect(page.getByText('本任务记录 · 通过 · 3 → 2 条', { exact: true })).toBeVisible();
    expect((await taskList()).some(item => item.task.id === taskId)).toBe(false);
    await page.reload();
    const changePath = `/api/v1/changes/${candidate.id}`;
    const [approved] = await Promise.all([post(changePath + '/approve'), page.getByRole('button', { name: '批准发布' }).click()]);
    expect(approved.status()).toBe(200);
    const release: StudioRelease = await approved.json();
    expect(release).toMatchObject({ operation: 'approve', taskId, fromRevision: 0, revision: 1,
      candidateDigest: candidate.digest, evidenceRef: candidate.evaluation.ref });
    await expect(page.getByText('已发布 · 修订 1', { exact: true })).toBeVisible();

    await query.fill(`@${taskId}`);
    await expect(page.getByRole('button', { name: new RegExp(title) })).toBeVisible();
    await page.getByRole('link', { name: '任务', exact: true }).click();
    const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    await expect(card.getByText('修订 1', { exact: true })).toBeVisible();
    const runPath = `/api/v1/tasks/${taskId}/runs`;
    const [started] = await Promise.all([post(runPath), card.getByRole('button', { name: '运行', exact: true }).click()]);
    expect(started.status()).toBe(202);
    const runId = (await started.json()).run.id as string;
    await expect.poll(async () => (await readRun(runId)).run.state, { timeout: 20_000 }).toBe('succeeded');
    const finished = await readRun(runId);
    expect(finished.run).toMatchObject({ taskId, revision: 1, modelCalls: 0 });
    const invocation = finished.events.find(event => event.type === 'sandbox.completed');
    expect(invocation).toMatchObject({ origin: 'process', evidenceRef: expect.stringMatching(digest),
      data: { phase: 'execution', itemCount: 2, exitCode: 0 } });
    expect(finished.events.find(event => event.type === 'sandbox.started')?.data.candidateHash).toBe(candidate.binding.candidateHash);
    expect(finished.events.find(event => event.type === 'run.succeeded')?.data).toMatchObject({
      modelCalls: 0, result: [{ title: '待审报告' }, { title: '待审说明' }],
    });
    await page.reload();
    await card.getByText('最近运行', { exact: true }).click();
    await card.getByRole('button', { name: /succeeded/ }).click();
    await page.getByText(/^实际轨迹与自述/).click();
    await expect(page.getByText(/"title": "待审报告"/)).toBeVisible();
    await expect(page.getByText('sandbox.completed', { exact: true })).toBeVisible();

    const rules = join(directory, 'rules.json');
    await writeFile(rules, JSON.stringify([{ taskId, enabled: true, hypothesis: 'Reduce false positives',
      sourceRunIds: [], dataset: { minCandidateBps: 10_000, maxRegressionBps: 0,
        cases: ['replay', 'holdout'].map(split => ({ id: split, taskId, split, input: [{ title: split }], expected: [] })) } }]));
    await app.close();
    app = await service(directory, undefined, undefined, rules);
    origin = new URL(app.endpoint).origin;
    await page.goto(endpoint(`/reading?view=studio&session=${draft.id}`));
    await page.getByRole('button', { name: '改进计划', exact: true }).click();
    const plans = page.getByRole('region', { name: '已登记的改进计划' });
    await expect(plans.getByText(/计划修订 1 · 已启用/)).toBeVisible();
    const [activation] = await Promise.all([post(`/api/v1/evolution/plans/${taskId}`),
      plans.getByRole('button', { name: `停用${title}的改进计划` }).click()]);
    expect(activation.status()).toBe(200);
    await expect(plans.getByText(/计划修订 2 · 已停用/)).toBeVisible();
    await page.screenshot({ path: info.outputPath('evolution-plan.png') });
    await expect(runCli(['evolution', 'enable', taskId, '1'], origin)).rejects.toThrow('CONFLICT');
    await app.close();
    app = await service(directory, undefined, undefined, rules);
    origin = new URL(app.endpoint).origin;
    await expect(runCli(['evolution', 'list'], origin)).resolves.toEqual({
      items: [{ taskId, title, revision: 2, enabled: false }],
    });
    await expect(runCli(['evolution', 'enable', taskId, '2'], origin)).resolves.toEqual({ taskId, title, revision: 3, enabled: true });
    const taskModels = await runCli(['tasks', 'models', taskId], origin);
    expect(taskModels).toMatchObject({ revision: 0, preferred: null });
    const modelSettings = join(directory, 'model-policy.json');
    await writeFile(modelSettings, JSON.stringify({ ...taskModels as object, frequency: 'low' }));
    await expect(runCli(['tasks', 'set-models', taskId, modelSettings], origin)).resolves.toMatchObject({ revision: 1, frequency: 'low' });
    await page.goto(endpoint(`/reading?view=studio&session=${draft.id}`));
    const [rolledBack] = await Promise.all([post(changePath + '/rollback'), page.getByRole('button', { name: '回退到发布前' }).click()]);
    expect(rolledBack.status()).toBe(200);
    const withdrawal: StudioRelease = await rolledBack.json();
    expect(withdrawal).toMatchObject({ operation: 'rollback', taskId, fromRevision: 1, revision: 2, candidateDigest: candidate.digest });
    await expect(page.getByText('已回退 · 修订 2', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: '任务', exact: true }).click();
    await expect(card.getByText('已停用', { exact: true })).toBeVisible();
    await expect(card.getByRole('button', { name: '运行', exact: true })).toBeDisabled();
    const blocked = await page.request.post(endpoint(runPath), { headers: { Origin: origin, 'Idempotency-Key': 'withdrawn-fixture' } });
    expect(blocked.status()).toBe(403);
    expect((await readRun(runId)).events).toEqual(finished.events);
    expect((await taskList()).find(item => item.task.id === 'reading')?.task).toEqual(unrelated.task);
    const proof = info.outputPath('automation-evidence.json');
    await mkdir(dirname(proof), { recursive: true });
    await writeFile(proof, JSON.stringify({ taskId, draftId: draft.id, candidateId: candidate.id, candidateDigest: candidate.digest,
      scriptDigest: candidate.binding.candidateHash, evaluation: candidate.evaluation.ref, isolation: candidate.isolation,
      release, withdrawal, runId, execution: invocation?.evidenceRef, result: finished.events.at(-1)?.data.result,
      executionAfterWithdrawal: blocked.status(), evolutionActivation: { afterRestart: 2, enabledByCli: 3 } }, null, 2));
  } finally {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
