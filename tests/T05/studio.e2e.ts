import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { service } from '../fixtures/reading-service.js';

test('T05-C05 browser scope slice restores the workshop target after refresh', async ({ page }) => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-studio-e2e-'));
  const app = await service(dir);
  try {
    await page.goto(app.endpoint + '?view=studio');
    const input = page.getByRole('textbox', { name: '修改请求' });
    await input.fill('@阅读');
    await page.getByRole('button', { name: /阅读收藏.*reading/ }).click();
    await expect(page.getByRole('heading', { name: '正在修改 · 阅读收藏' })).toBeVisible();
    await input.fill('最多显示 5 篇，收藏放最前面');
    await page.getByRole('button', { name: '保存请求' }).click();
    await expect(page.getByText('最多显示 5 篇，收藏放最前面', { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { name: '正在修改 · 阅读收藏' })).toBeVisible();
    await input.fill('再改成 3 篇');
    await page.getByRole('button', { name: '保存请求' }).click();
    await expect(page.getByText('再改成 3 篇', { exact: true })).toBeVisible();
    await expect(page.getByText('等待配置获准的模型。修改请求会保存在本机。')).toBeVisible();
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T05-C01 local settings slice publishes a tested candidate through Studio and rolls it back', async ({ page }, info) => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-studio-release-edge-'));
  const items = Array.from({ length: 8 }, (_, index) =>
    `<item><title>Article ${index + 1}</title><link>https://example.com/${index + 1}</link></item>`).join('');
  const fixture = createServer((_req, res) => res.end(`<rss><channel><title>Fixture</title>${items}</channel></rss>`));
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const address = fixture.address();
  if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
  const file = join(dir, 'sources.json');
  writeFileSync(file, JSON.stringify([{ id: 'fixture', name: 'Test feed', url: `http://127.0.0.1:${address.port}/rss` }]));
  const app = await service(dir, file);
  try {
    await page.goto(app.endpoint);
    const run = page.getByRole('button', { name: '运行', exact: true });
    const articles = page.getByRole('article');
    await run.click();
    await expect(articles).toHaveCount(8);
    await articles.last().getByRole('button', { name: '收藏', exact: true }).click();
    await expect(articles.last().getByRole('button', { name: '取消收藏' })).toBeVisible();
    await page.getByRole('link', { name: '工坊', exact: true }).click();
    await page.getByRole('textbox', { name: '修改请求' }).fill('@阅读');
    await page.getByRole('button', { name: /阅读收藏.*reading/ }).click();
    await page.getByLabel('每期篇数上限').fill('5');
    await page.getByRole('checkbox', { name: '收藏优先' }).check();
    await page.getByRole('button', { name: '评测候选' }).click();
    await expect(page.getByText('评测通过 · 待批准', { exact: true })).toBeVisible({ timeout: 20_000 });
    await page.getByText('查看评测和候选摘要').click();
    await expect(page.getByText('末篇已收藏 · 通过 · 8 → 5 篇')).toBeVisible();
    await page.screenshot({ path: info.outputPath('review.png') });
    await page.reload();
    await page.getByRole('button', { name: '批准发布' }).click();
    await expect(page.getByText('已发布 · 修订 2', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: /^最新一期/ }).click();
    await run.click();
    await expect(articles).toHaveCount(5);
    await expect(articles.first().getByRole('heading')).toHaveText('Article 8');
    await page.getByRole('link', { name: '工坊', exact: true }).click();
    await page.getByRole('button', { name: '回退到发布前' }).click();
    await expect(page.getByText('已回退 · 修订 3', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: /^最新一期/ }).click();
    await run.click();
    await expect(articles).toHaveCount(8);
    await expect(articles.last().getByRole('button', { name: '取消收藏' })).toBeVisible();
  } finally {
    await app.close();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
