import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { service } from '../fixtures/reading-service.js';

test('T09 edits, compares and restores task Context after refresh', async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), 'doself-context-edge-'));
  const app = await service(dir);
  try {
    await page.goto(`${app.endpoint}?view=tasks`);
    const reading = page.getByRole('article').filter({ has: page.getByRole('heading', { name: '阅读收藏', exact: true }) });
    await reading.getByRole('button', { name: 'Context', exact: true }).click();
    await expect(reading.getByRole('heading', { name: '任务 Context · 修订 0' })).toBeVisible();
    await reading.getByRole('button', { name: '添加模块' }).click();
    await reading.getByLabel('模块标识').fill('reading-note');
    await reading.getByLabel('内容').fill('第一份合成 Context');
    await reading.getByRole('button', { name: '保存 Context' }).click();
    await expect(reading.getByRole('heading', { name: '任务 Context · 修订 1' })).toBeVisible();
    await reading.getByLabel('内容').fill('第二份合成 Context');
    await reading.getByRole('button', { name: '保存 Context' }).click();
    await expect(reading.getByRole('heading', { name: '任务 Context · 修订 2' })).toBeVisible();

    await page.reload();
    await reading.getByRole('button', { name: 'Context', exact: true }).click();
    await expect(reading.getByLabel('内容')).toHaveValue('第二份合成 Context');
    await reading.getByLabel('历史修订').selectOption('1');
    await reading.getByRole('button', { name: '比较修订' }).click();
    await reading.getByText('reading-note · 已修改', { exact: true }).click();
    await expect(reading.getByText(/第一份合成 Context/)).toBeVisible();
    await reading.getByRole('button', { name: '恢复选中修订' }).click();
    await expect(reading.getByRole('heading', { name: '任务 Context · 修订 3' })).toBeVisible();
    await expect(reading.getByLabel('内容')).toHaveValue('第一份合成 Context');
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
