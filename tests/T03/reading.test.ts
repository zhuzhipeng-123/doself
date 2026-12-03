import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import { parseWechatArticle } from '../../src/adapters/http/reading/wechat.js';
import { wechatOriginal } from '../../plugins/reading/wechat.js';
import type { FeedResult } from '../../src/contracts/reading.js';

it('T03-C07 accepts canonical WeChat articles and reads the account name from public article metadata', () => {
  expect(wechatOriginal('https://mp.weixin.qq.com/s/example?utm_source=share#wechat_redirect'))
    .toBe('https://mp.weixin.qq.com/s/example');
  expect(wechatOriginal('https://mp.weixin.qq.com/s?mid=42&idx=1&__biz=TEST%3D&sn=' + 'a'.repeat(32) + '&scene=1'))
    .toBe('https://mp.weixin.qq.com/s?__biz=TEST%3D&mid=42&idx=1&sn=' + 'a'.repeat(32));
  for (const invalid of ['https://mp.weixin.qq.com.example.org/s/example', 'https://example.org@mp.weixin.qq.com/s/example',
    'https://mp.weixin.qq.com/mp/profile_ext', 'https://mp.weixin.qq.com:444/s/example', 'https://mp.weixin.qq.com/s?mid=1']) {
    expect(wechatOriginal(invalid)).toBeUndefined();
  }
  const html = `<meta property="og:title" content="Article &amp; Notes" />
    <meta property="og:article:author" content="Editor" />
    <script>var user_name = "gh_a1b2c3d4e5"; var nickname = htmlDecode("Fixture &amp; Publisher");</script>`;
  expect(parseWechatArticle(html)).toEqual({
    id: 'gh_a1b2c3d4e5', name: 'Fixture & Publisher', articleTitle: 'Article & Notes', verified: true,
  });
  expect(parseWechatArticle('<title>请完成验证</title>')).toBeUndefined();
});

it('T03-C02 keeps one reminder across duplicate wakeups and hides it after a read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-reminder-'));
  const filename = join(dir, 'doself.sqlite');
  let now = Date.parse('2026-11-30T01:00:00Z');
  const feed: FeedResult = { status: 'updated', items: [{
    key: 'one', title: 'Fixture reading', url: 'https://example.com/reading', publishedAt: null, excerpt: '', github: [],
  }], exitCode: 0, hash: 'fixture', httpStatus: 200, error: null };
  const app = await createReadingApp({ filename, now: () => now, collect: async () => feed,
    sources: [{ id: 'fixture', name: 'Feed', url: 'https://example.com/rss' }] });
  try {
    app.run('once');
    await app.idle();
    const ref = app.view().latest?.articles[0]?.collectionRef;
    expect(ref).toBeDefined();
    app.update({ ...ref!, action: 'readLater', value: true });
    now += 24 * 60 * 60 * 1000 - 1;
    expect(app.view().reminders).toEqual([]);
    now++;
    app.tick();
    app.tick();
    expect(app.view().reminders).toHaveLength(1);
    app.update({ ...ref!, action: 'read', value: true });
    now += 24 * 60 * 60 * 1000;
    expect(app.view().reminders).toEqual([]);
    const db = new DatabaseSync(filename);
    try {
      expect(db.prepare('SELECT count(*) AS n FROM reading_reminders').get()?.n).toBe(1);
      expect(db.prepare('SELECT count(*) AS n FROM reading_feedback').get()?.n).toBe(2);
    } finally {
      db.close();
    }
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
