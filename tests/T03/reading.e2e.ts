import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { ReadingView, ReadingHttpPort } from '../../src/contracts/reading.js';
import { service } from '../fixtures/reading-service.js';

const view = async (page: Page): Promise<ReadingView> => (await page.request.get(new URL('/api/v1/reading', page.url()).href)).json();
const evidence = async (page: Page, id: string): Promise<ReturnType<ReadingHttpPort['evidence']>> =>
  (await page.request.get(new URL(`/api/v1/runs/${id}`, page.url()).href)).json();

async function collect(page: Page, expected: 'succeeded' | 'failed' = 'succeeded') {
  const [response] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST' && /\/tasks\/reading\/runs$/.test(response.url())),
    page.getByRole('button', { name: '运行', exact: true }).click(),
  ]);
  expect(response.status()).toBe(202);
  const result = await response.json();
  const id = String(result.run.id);
  await expect.poll(async () => (await evidence(page, id)).run.state, { timeout: 25_000 }).toBe(expected);
  await expect(page.getByRole('button', { name: '运行', exact: true })).toBeEnabled();
  return evidence(page, id);
}

type Batch = { items: number[]; version: string; mode?: 'short' | '304' | 'empty' };

test('T03-C01/C04/C05 preserves collection across new editions, truncated feeds and restart', async ({ page }) => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-reading-e2e-'));
  let first: Batch = { items: [1, 2, 3, 4, 5, 6, 7, 8], version: 'mon' };
  let second: Batch = { items: [1], version: 'mon' };
  let base = '';
  const headers: Array<{ path: string; etag?: string }> = [];
  const fixture = createServer((req, res) => {
    if (req.url?.startsWith('/entry/')) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><title>Fixture original</title><h1>Fixture original ${req.url.slice(7)}</h1>`);
      return;
    }
    const path = req.url ?? '/';
    const batch = path === '/a' ? first : second;
    headers.push({ path, etag: req.headers['if-none-match'] });
    if (batch.mode === '304') {
      res.writeHead(304).end();
      return;
    }
    const items = (batch.mode === 'empty' ? [] : batch.items).map(n => `<item><guid>${batch.version}-${n}</guid>
      <title>Fixture article ${n}</title><link>${base}/entry/${n}?utm_source=${path.slice(1)}</link>
      <description>Edition ${batch.version} version of article ${n}</description></item>`).join('');
    const full = `<rss version="2.0"><channel><title>Fixture</title>${items}</channel></rss>`;
    res.setHeader('etag', `"${batch.version}"`);
    res.end(batch.mode === 'short' ? full.slice(0, -6) : full);
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const address = fixture.address();
  if (!address || typeof address === 'string') throw new Error('Fixture did not listen');
  base = `http://127.0.0.1:${address.port}`;
  const file = join(dir, 'feeds.json');
  writeFileSync(file, JSON.stringify([
    { id: 'one', name: 'Fixture A', url: `${base}/a` }, { id: 'two', name: 'Fixture B', url: `${base}/b` },
  ]));
  let app: Awaited<ReturnType<typeof service>> | undefined;
  try {
    app = await service(dir, file);
    const foreignPost = await page.request.post(new URL('/api/v1/tasks/reading/runs', app.endpoint).href, {
      headers: { Origin: 'https://other.example', 'Idempotency-Key': 'blocked' },
    });
    expect(foreignPost.status()).toBe(403);
    await page.goto(app.endpoint);
    const monday = await collect(page);
    expect(monday.edition?.articles).toHaveLength(8);
    expect(monday.edition?.articles[0]?.sources).toHaveLength(2);
    const initial = monday.edition?.articles[7];
    const last = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Fixture article 8' }) });
    await last.getByRole('button', { name: '收藏', exact: true }).click();
    await expect(last.getByRole('button', { name: '取消收藏' })).toBeVisible();
    await last.getByRole('button', { name: '稍后读', exact: true }).click();
    await expect(last.getByRole('button', { name: '移出稍后读' })).toBeVisible();

    first = { items: [1, 8, 2], version: 'tue' };
    second = { ...second, mode: '304' };
    const tuesday = await collect(page);
    expect(tuesday.edition?.articles[1]).toMatchObject({ articleId: initial?.articleId, saved: true, readLater: true });
    expect(tuesday.edition?.articles[1]?.sources[0]?.itemKey).toBe('tue-8');
    first = { items: [1], version: 'wed' };
    second = { items: [], version: 'wed', mode: 'empty' };
    const wednesday = await collect(page);
    expect(wednesday.edition?.articles.map(article => article.title)).toEqual(['Fixture article 1']);
    expect((await view(page)).sources.map(source => source.status)).toEqual(['updated', 'empty']);
    const lastSuccess = (await view(page)).sources[0]?.lastSuccessAt;

    first = { items: [9], version: 'broken', mode: 'short' };
    second = { items: [9], version: 'thu' };
    const thursday = await collect(page);
    expect(thursday.edition?.articles.map(article => article.title)).toEqual(['Fixture article 1', 'Fixture article 9']);
    expect((await view(page)).sources[0]).toMatchObject({ status: 'failed', lastSuccessAt: lastSuccess });
    first = { items: [], version: 'still', mode: '304' };
    second = { items: [8], version: 'broken', mode: 'short' };
    const unchanged = await collect(page);
    expect(unchanged.edition?.articles.map(article => article.title)).toEqual(['Fixture article 1', 'Fixture article 9']);
    expect(headers.filter(header => header.path === '/a').at(-1)?.etag).toBe('"wed"');
    first = { items: [8], version: 'all-broken', mode: 'short' };
    const allFailed = await collect(page, 'failed');
    expect(allFailed.edition).toBeNull();
    expect((await view(page)).latest?.id).toBe(unchanged.edition?.id);

    await app.close();
    app = await service(dir, file);
    await page.goto(`${app.endpoint}?view=saved`);
    await expect(last.getByRole('heading', { name: 'Fixture article 8' })).toHaveCount(1);
    const [opened] = await Promise.all([page.waitForEvent('popup'), last.getByRole('link', { name: '打开原文' }).click()]);
    await expect(opened.getByRole('heading', { name: 'Fixture original 8?utm_source=a' })).toBeVisible();
    await opened.close();
    await last.getByRole('button', { name: '标为已读' }).click();
    await expect(last.getByRole('button', { name: '标为未读' })).toBeVisible();
    for (const historical of [monday, tuesday]) {
      const old = await evidence(page, historical.run.id);
      const article = old.edition?.articles.find(item => item.articleId === initial?.articleId);
      expect(article).toMatchObject({ saved: true, readLater: true, readAt: expect.any(String) });
      expect(article?.excerpt).toContain(historical === monday ? 'Edition mon' : 'Edition tue');
    }
    await last.getByRole('button', { name: '取消收藏' }).click();
    await expect(last).toHaveCount(0);
    expect((await evidence(page, monday.run.id)).edition?.articles[7]?.saved).toBe(false);
    expect((await evidence(page, tuesday.run.id)).edition?.articles[1]?.saved).toBe(false);
    await expect(page.getByRole('link', { name: /稍后读/ })).toContainText('1');
    expect((await view(page)).runs.every(run => run.modelCalls === 0)).toBe(true);
  } finally {
    await app?.close();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T03-C03 collects a real article in Edge and reopens it from saved', async ({ page }) => {
  test.skip(process.env.DOSELF_LIVE_TEST !== '1', 'Opt in to public RSS/Atom and original article GET requests');
  const dir = mkdtempSync(join(tmpdir(), 'doself-reading-real-'));
  const app = await service(dir);
  try {
    await page.goto(app.endpoint);
    const result = await collect(page);
    const wechat = page.getByRole('region', { name: '公众号内容' });
    const news = page.getByRole('region', { name: '卡兹克新闻' });
    for (const id of ['T9_acg247gxzUNL4j5zrCw', 'MyNWZlURmO0xIxQpMOQZWg']) {
      const original = page.locator(`a[href="https://mp.weixin.qq.com/s/${id}"]`);
      await expect(wechat.getByRole('link', { name: /打开原文/ }).and(original)).toBeVisible();
    }
    expect(result.events.find(event => event.type === 'catalog.loaded')?.data).toMatchObject({ exitCode: null, items: 2 });
    const candidates = (result.edition?.articles ?? []).filter(item => item.originalUrl &&
      item.sources.some(source => source.id === 'aihot' && source.section === 'news') &&
      !['x.com', 'twitter.com', 'www.youtube.com'].includes(new URL(item.originalUrl).hostname)).slice(0, 12);
    let known: typeof candidates[number] | undefined;
    const checked: string[] = [];
    for (let offset = 0; offset < candidates.length && !known; offset += 4) {
      const batch = await Promise.all(candidates.slice(offset, offset + 4).map(async item => {
        const url = new URL(item.originalUrl!);
        try {
          const response = await page.request.get(url.href, { timeout: 5000 });
          try {
            checked.push(`${url.hostname}: HTTP ${response.status()}`);
            return response.ok() ? item : undefined;
          } finally { await response.dispose(); }
        } catch {
          checked.push(`${url.hostname}: request failed`);
          return undefined;
        }
      }));
      known = batch.find(item => item !== undefined);
    }
    expect(known, `No accessible AIHOT original among ${checked.join(', ')}`).toBeDefined();
    const article = news.locator('article').filter({ has: page.getByRole('heading', { name: known!.title, exact: true }) });
    await expect(article.getByRole('heading')).toHaveText(known!.title);
    await expect(article.getByRole('link', { name: /打开原文/ })).toHaveAttribute('href', known!.originalUrl!);
    const originalResponse = page.context().waitForEvent('response', {
      predicate: response => {
        let request = response.request();
        const redirected = request.isNavigationRequest();
        for (let prior = request.redirectedFrom(); prior; prior = request.redirectedFrom()) request = prior;
        return redirected && request.url() === new URL(known!.originalUrl!.split('#')[0]!).href && response.ok();
      },
      timeout: 20_000,
    });
    const [opened] = await Promise.all([page.waitForEvent('popup'), article.getByRole('link', { name: /打开原文/ }).click(), originalResponse]);
    await expect(opened).toHaveURL(/^https:\/\//, { timeout: 15_000 });
    await opened.waitForLoadState('domcontentloaded');
    await expect.poll(() => opened.title()).not.toBe('');
    await opened.close();
    await article.getByRole('button', { name: '收藏', exact: true }).click();
    await expect(article.getByRole('button', { name: '取消收藏' })).toBeVisible();
    await page.getByRole('link', { name: /^收藏/ }).click();
    await page.reload();
    await expect(page.getByRole('heading', { name: known!.title })).toBeVisible();
    await page.getByRole('button', { name: '查看运行证据' }).click();
    await expect(page.getByRole('heading', { name: '运行证据' })).toBeVisible();
    expect(result.run.modelCalls).toBe(0);
    expect(result.edition?.hash).toMatch(/^[a-z0-9]{64}$/);
    expect(result.events.some(event => event.type === 'tool.exited' && event.data.exitCode === 0)).toBe(true);
    const target = process.env.DOSELF_TEST_EVIDENCE_DIR;
    if (target) {
      const folder = resolve(target);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'live-run.json'), JSON.stringify({
        run: result.run, events: result.events, artifactId: result.edition?.id,
        artifactHash: result.edition?.hash, article: { title: known!.title, url: known!.url, originalUrl: known!.originalUrl },
      }, null, 2));
      await page.goto(app.endpoint);
      await expect(page.locator('article').first().getByRole('heading')).toBeVisible();
      await page.screenshot({ path: join(folder, 'reading-desktop.png') });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: join(folder, 'reading-mobile.png') });
    }
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T03-C06 separates the reading sections and keeps manually added WeChat articles after restart', async ({ page }) => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-reading-categories-'));
  const file = join(dir, 'feeds.json');
  const fixture = createServer((req, res) => res.end(`<rss><channel><title>Feed</title><item>
    <title>${req.url === '/wechat' ? 'WeChat sample' : 'AIHOT sample'}</title><link>https://example.com${req.url}</link>
    </item></channel></rss>`));
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const address = fixture.address();
  if (!address || typeof address === 'string') throw new Error('Fixture did not listen');
  const local = `http://127.0.0.1:${address.port}`;
  writeFileSync(file, JSON.stringify([
    { id: 'wechat-source', name: 'WeChat RSS', url: local + '/wechat', section: 'wechat' },
    { id: 'news-source', name: 'News RSS', url: local + '/news', section: 'news' },
  ]));
  let app: Awaited<ReturnType<typeof service>> | undefined;
  try {
    app = await service(dir, file);
    await page.goto(app.endpoint);
    await collect(page);
    const wechat = page.getByRole('region', { name: '公众号内容' });
    const news = page.getByRole('region', { name: '卡兹克新闻' });
    await expect(wechat.getByRole('heading', { name: 'WeChat sample' })).toBeVisible();
    await expect(wechat.getByRole('heading', { name: 'AIHOT sample' })).toHaveCount(0);
    await expect(news.getByRole('heading', { name: 'AIHOT sample' })).toBeVisible();
    await expect(news.getByRole('heading', { name: 'WeChat sample' })).toHaveCount(0);
    await wechat.getByText('添加公众号文章').click();
    await wechat.getByLabel('公众号原文链接').fill('https://example.com/not-wechat');
    await wechat.getByRole('button', { name: '收录文章' }).click();
    await expect(page.getByRole('alert')).toContainText('微信公众号文章的原文链接');
    await wechat.getByLabel('公众号原文链接').fill('https://mp.weixin.qq.com/s/local-fixture');
    await wechat.getByLabel('标题（选填）').fill('Manual WeChat article');
    await wechat.getByRole('button', { name: '收录文章' }).click();
    await expect(wechat.getByRole('heading', { name: 'Manual WeChat article' })).toBeVisible();
    await app.close();
    app = await service(dir, file);
    await page.goto(app.endpoint);
    await expect(wechat.getByRole('heading', { name: 'Manual WeChat article' })).toBeVisible();
    await page.getByRole('link', { name: /^收藏/ }).click();
    await expect(page.getByRole('heading', { name: 'Manual WeChat article' })).toBeVisible();
  } finally {
    await app?.close();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
