import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { Control } from '../../src/control/index.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import type { InteractionInput } from '../../src/contracts/interaction.js';
import { service } from '../fixtures/reading-service.js';

test('T06-C01 persists browser replies, rejects a mismatched item and keeps declined runs stopped', async ({ page }, info) => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-inbox-edge-'));
  const filename = join(dir, 'test.sqlite');
  const store = new SqliteControlStore(filename);
  const initial = Date.now();
  const control = new Control(store, { now: () => initial - 60_000 });
  const options = [{ id: 'one', label: '选项一' }, { id: 'two', label: '选项二' }];
  const cases: Array<{ id: string; input: InteractionInput }> = [
    { id: '文本', input: { kind: 'text' } },
    { id: '数值', input: { kind: 'number', min: 0, max: 12 } },
    { id: '单选', input: { kind: 'single', options } },
    { id: '多选', input: { kind: 'multiple', options } },
    { id: '评分', input: { kind: 'rating' } },
    { id: '纠错', input: { kind: 'correction' } },
    { id: '审批', input: { kind: 'approval' } },
    { id: '过期', input: { kind: 'approval' } },
    { id: '其他账号', input: { kind: 'text' } },
  ];
  const IDs = new Map<string, string>();
  const runs = new Map<string, string>();
  try {
    control.createTask('inbox-fixture', { title: 'Inbox fixture', kind: 'agent', timezone: 'Asia/Singapore',
      steps: [{ id: 'fixture', kind: 'harness', capability: 'fixture@1' }], modelBudget: 0 });
    for (const [index, example] of cases.entries()) {
      const principal = example.id === '其他账号' ? 'foreign' : 'local';
      const { run } = control.startRun({ taskId: 'inbox-fixture', triggerId: 'fixture', cause: 'test', principal,
        idempotencyKey: `question-${index}`, hop: 0 });
      const id = `interaction-${index}`;
      IDs.set(example.id, id);
      runs.set(example.id, run.id);
      control.report(control.claim(run.id, 'fixture-worker').lease, {
        kind: 'wait', interactionId: id, principal, continuation: 'after-answer', prompt: example.id,
        input: example.input, expiresAt: new Date(initial + (example.id === '过期' ? -1_000 : 600_000)).toISOString(),
        target: { artifactId: 'artifact-1', itemKey: `item-${index}`, artifactRevision: 2 },
      });
    }
  } finally {
    store.close();
  }

  const app = await service(dir);
  try {
    await page.goto(app.endpoint + '?view=inbox');
    const card = (name: string) => page.getByRole('article').filter({ has: page.getByRole('heading', { name, exact: true }) });
    await expect(card('过期')).toContainText('已过期');
    await expect(card('其他账号')).toHaveCount(0);
    const origin = new URL(app.endpoint).origin;
    const wrong = await page.request.post(`${origin}/api/v1/interactions/${IDs.get('文本')}/responses`, {
      headers: { Origin: origin }, data: { responseId: 'wrong-item', value: 'hello',
        target: { artifactId: 'artifact-1', itemKey: 'item-1', artifactRevision: 2 } },
    });
    expect(wrong.status()).toBe(409);
    await expect(card('文本')).toContainText('待回复');
    expect((await page.request.get(`${origin}/api/v1/runs/${runs.get('其他账号')}`)).status()).toBe(404);
    await page.screenshot({ path: info.outputPath('inbox.png') });
    const enter = async (name: string, value: string) => {
      await card(name).getByLabel(/回复$|评分|纠错内容/).fill(value);
      await card(name).getByRole('button', { name: '提交回复' }).click();
      await expect(card(name)).toContainText('已回复');
    };
    await enter('文本', 'hello');
    await enter('数值', '4.5');
    await card('单选').getByRole('combobox').selectOption('two');
    await card('单选').getByRole('button', { name: '提交回复' }).click();
    await expect(card('单选')).toContainText('已回复');
    await card('多选').getByRole('checkbox', { name: '选项一' }).check();
    await card('多选').getByRole('checkbox', { name: '选项二' }).check();
    await card('多选').getByRole('button', { name: '提交回复' }).click();
    await expect(card('多选')).toContainText('已回复');
    await enter('评分', '5');
    await enter('纠错', 'corrected');
    await card('审批').getByRole('button', { name: '拒绝' }).click();
    await expect(card('审批')).toContainText('已拒绝');
    await page.reload();
    await expect(card('纠错')).toContainText('已回复');
    await expect(card('审批')).toContainText('已拒绝');
    const stored = new SqliteControlStore(filename);
    try {
      const finished = stored.interaction(IDs.get('多选')!);
      expect(finished?.response).toMatchObject({ value: ['one', 'two'], target: { itemKey: 'item-3' } });
      expect(stored.run(runs.get('审批')!)).toMatchObject({ state: 'cancelled', reason: 'USER_REJECTED' });
      const { principal: _, interactionId: __, ...body } = finished!.response!;
      const duplicate = await page.request.post(`${origin}/api/v1/interactions/${IDs.get('多选')}/responses`, {
        headers: { Origin: origin }, data: body,
      });
      expect(await duplicate.json()).toMatchObject({ duplicate: true, runId: runs.get('多选') });
      expect(stored.events(runs.get('多选')!).filter(event => event.type === 'interaction.answered')).toHaveLength(1);
    } finally {
      stored.close();
    }
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
