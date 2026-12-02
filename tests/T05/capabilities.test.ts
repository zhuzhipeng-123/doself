import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import { serveReading } from '../../src/adapters/http/reading/server.js';
import { runCli } from '../../src/bootstrap/cli.js';

it('T05 capabilities discover CLI and Skill and record separate capability Runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'doself-capabilities-'));
  const fixture = createServer((_req, res) => res.end(
    '<rss><channel><title>Capability feed</title><item><title>CLI headline</title><link>https://example.com/article</link></item></channel></rss>'));
  await new Promise<void>(ready => fixture.listen(0, '127.0.0.1', ready));
  const fixtureAddress = fixture.address();
  if (!fixtureAddress || typeof fixtureAddress === 'string') throw new Error('Fixture did not bind');
  const app = await createReadingApp({ filename: join(root, 'state.sqlite'), sources: [
    { id: 'fixture', name: 'Capability feed', url: `http://127.0.0.1:${fixtureAddress.port}/rss` },
  ] });
  // Only API responses are exercised, so the fixture page does not use Vite.
  const port = await serveReading(app, { port: 0, webRoot: resolve('web/reading') });
  try {
    const address = port.address();
    if (!address || typeof address === 'string') throw new Error('DoSelf did not bind');
    const call = (args: string[]) => runCli(args, `http://127.0.0.1:${address.port}`);
    expect(await call(['capabilities', 'list', '--kind', 'cli', '--query', 'feed'])).toMatchObject({
      items: [{ id: 'fetch-feed@1', kind: 'cli', referencedBy: ['reading'] }],
    });
    expect(await call(['capabilities', 'list', '--kind', 'skill'])).toMatchObject({
      items: [{ id: 'reading-collection@1', dependencies: ['fetch-feed@1'] }],
    });
    const check = await call(['capabilities', 'check', 'fetch-feed@1', '--wait']) as ReturnType<typeof app.evidence>;
    expect(check.run).toMatchObject({ state: 'succeeded', modelCalls: 0 });
    expect(check.events.some(event => event.type === 'tool.exited' && event.data.exitCode === 0)).toBe(true);
    expect(app.view().latest).toBeNull();
    const reading = await call(['reading', 'run', '--wait']) as ReturnType<typeof app.evidence>;
    const first = reading.edition?.articles[0];
    expect(first?.title).toBe('CLI headline');
    await call(['reading', 'save', first!.collectionRef.artifactId, first!.collectionRef.itemKey]);
    expect(app.view().saved[0]?.articleId).toBe(first?.articleId);
    const registry = await call(['capabilities', 'get', 'fetch-feed@1']);
    expect(registry).toMatchObject({
      lastCheck: { runId: check.run.id, state: 'succeeded' }, lastUsed: { runId: reading.run.id },
    });
  } finally {
    await new Promise<void>(ready => port.close(() => ready()));
    await app.close();
    await new Promise<void>(ready => fixture.close(() => ready()));
    rmSync(root, { recursive: true, force: true });
  }
});
