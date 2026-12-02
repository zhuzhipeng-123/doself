import { createServer, type Server } from 'node:http';
import { gzipSync } from 'node:zlib';
import { afterEach, expect, it } from 'vitest';
import { runFeedCli } from '../../src/adapters/http/reading/feed.js';
import { chooseEdition, normalizeArticleUrl } from '../../plugins/reading/index.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

it('T03-C05 distinguishes complete RSS and Atom, 304, empty and truncated responses', async () => {
  const rss = '<rss version="2.0"><channel><title>Fixture</title><item><guid>1</guid><title>Paper</title><link>https://example.com/a?utm_source=fixture</link><description><![CDATA[<p>Excerpt</p>]]></description></item></channel></rss>';
  const atom = '<feed xmlns="http://www.w3.org/2005/Atom"><title>Fixture</title><entry><id>2</id><title>Note</title><link href="https://example.com/a#here"/><content type="html">&lt;p&gt;Atom body&lt;/p&gt;</content></entry></feed>';
  const server = createServer((req, res) => {
    if (req.headers['if-none-match'] === '"v1"') {
      res.writeHead(304).end();
      return;
    }
    if (req.url === '/news') {
      const news = rss.replace('<p>Excerpt</p>', '<p>Excerpt</p><a href="https://publisher.example/story">原文</a>');
      expect(req.headers['accept-encoding']).toContain('gzip');
      res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(news));
      return;
    }
    const body = req.url === '/atom' ? atom : req.url === '/empty' ? '<rss><channel><title>Empty</title></channel></rss>' :
      req.url === '/short' ? rss.slice(0, -10) : rss;
    res.setHeader('etag', '"v1"');
    res.end(body);
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('Fixture did not listen');
  const url = `http://127.0.0.1:${address.port}`;
  const collect = (path: string, etag?: string) => runFeedCli({ url: url + path, etag });
  const [first, second, unchanged, empty, short] = await Promise.all([
    collect('/rss'), collect('/atom'), collect('/rss', '"v1"'), collect('/empty'), collect('/short'),
  ]);
  expect(first).toMatchObject({ status: 'updated', etag: '"v1"', items: [{ title: 'Paper', excerpt: 'Excerpt' }] });
  expect(second).toMatchObject({ status: 'updated', items: [{ title: 'Note', excerpt: 'Atom body' }] });
  expect(unchanged).toMatchObject({ status: 'not_modified', httpStatus: 304 });
  expect(empty).toMatchObject({ status: 'empty', items: [] });
  expect(short).toMatchObject({ status: 'failed', error: 'INVALID_XML', exitCode: 2 });
  expect(await runFeedCli({ url: url + '/news', originalLinks: true }))
    .toMatchObject({ status: 'updated', items: [{ title: 'Paper', originalUrl: 'https://publisher.example/story' }] });
});

it('T03-C01 merges link aliases, keeps semantic query parameters and preserves ordering', () => {
  expect(normalizeArticleUrl('https://example.com/a?issue=2&utm_source=letters#later'))
    .toBe('https://example.com/a?issue=2');
  expect(normalizeArticleUrl('file:///C:/test')).toBeUndefined();
  expect(normalizeArticleUrl('https://user:password@example.com/a')).toBeUndefined();
  const ordered = Array.from({ length: 8 }, (_, index) => ({ articleId: String(index + 1) }));
  expect(chooseEdition(ordered)).toEqual(ordered);
});
