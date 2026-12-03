import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { runCli } from '../../src/bootstrap/cli.js';
import { service } from '../fixtures/reading-service.js';

test('T03-C07 searches and imports official accounts, then finds the account and its article after restart', async ({ page }, info) => {
  const directory = await mkdtemp(join(tmpdir(), 'doself-wechat-'));
  let app = await service(directory);
  try {
    await page.goto(app.endpoint);
    const wechat = page.getByRole('region', { name: '公众号内容' });
    const results = wechat.getByRole('list', { name: '公众号结果' });
    const query = wechat.getByRole('searchbox', { name: '公众号名称或账号 ID' });
    const search = async (keyword: string) => {
      await query.fill(keyword);
      await wechat.getByRole('button', { name: '搜索公众号', exact: true }).click();
    };
    await wechat.getByText('搜索与导入公众号', { exact: true }).click();
    await search('卡兹克');
    await expect(results.getByText('数字生命卡兹克')).toBeVisible();
    await expect(results.getByText('已导入')).toBeVisible();
    await search('GH_BC02FF24AE0F');
    await expect(results.getByText('DeepSeek', { exact: true })).toBeVisible();
    await results.getByRole('button', { name: '导入 DeepSeek' }).click();
    await expect(wechat.getByRole('status').filter({ hasText: '已导入 DeepSeek，原文已收藏。' })).toBeVisible();
    const deepseekUrl = 'https://mp.weixin.qq.com/s/8Y1J1SYx3F6qTCtIlD3pWg';
    const articleTitle = 'DeepSeek 昇腾推理代码发布';
    await expect(wechat.getByRole('heading', { name: articleTitle })).toBeVisible();
    await expect(results.getByRole('link', { name: /查看原文/ })).toHaveAttribute('href', deepseekUrl);
    await search('没有这个公众号');
    await expect(wechat.getByText('没有找到匹配的公众号。')).toBeVisible();
    await expect(wechat.getByRole('link', { name: /搜狗微信搜索/ })).toHaveAttribute('href', /type=1&query=/);
    const manualUrl = 'https://mp.weixin.qq.com/s/manual-account-fixture';
    await wechat.getByLabel('原文链接', { exact: true }).fill(manualUrl);
    await wechat.getByLabel('公众号名称（无法识别时填写）').fill('示例研究小组');
    await wechat.getByLabel('原文标题（选填）').fill('示例研究记录');
    await wechat.getByRole('button', { name: '从原文导入公众号' }).click();
    await expect(wechat.getByRole('status').filter({ hasText: '已导入 示例研究小组，原文已收藏。' })).toBeVisible();
    await expect(results.getByText('手动收录')).toBeVisible();
    const endpoint = () => new URL(app.endpoint).origin;
    await expect(runCli(['reading', 'wechat-import', manualUrl + '?utm_source=share', '--account', '示例研究小组'], endpoint()))
      .resolves.toMatchObject({ name: '示例研究小组', articleUrl: manualUrl, imported: true });
    await expect(runCli(['reading', 'wechat-import', 'https://mp.weixin.qq.com/s/manual-second-article',
      '--account', '示例研究小组', '--title', '第二篇记录'], endpoint())).resolves.toMatchObject({ articleUrl: manualUrl });
    await expect(runCli(['reading', 'wechat-import', 'https://example.org/s/invalid'], endpoint()))
      .rejects.toThrow('INVALID_INPUT');
    await app.close();
    app = await service(directory);
    await page.goto(app.endpoint);
    await page.setViewportSize({ width: 390, height: 844 });
    await wechat.getByText('搜索与导入公众号', { exact: true }).click();
    await search('深度求索');
    await expect(results.getByText('已导入')).toBeVisible();
    await expect(runCli(['reading', 'wechat-search', '示例研究'], endpoint())).resolves.toMatchObject({
      items: [{ name: '示例研究小组', articleUrl: manualUrl, imported: true, verified: false }],
    });
    await page.screenshot({ path: info.outputPath('wechat-directory-mobile.png') });
    await page.getByRole('link', { name: /^收藏/ }).click();
    await expect(page.getByRole('heading', { name: articleTitle })).toBeVisible();
    await expect(page.getByRole('heading', { name: '示例研究记录' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '第二篇记录' })).toBeVisible();
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
