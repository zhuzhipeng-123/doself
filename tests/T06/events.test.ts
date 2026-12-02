import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import type { Run } from '../../src/contracts/control.js';
import type { RunEvent } from '../../src/contracts/index.js';
import { writeRunEvents } from '../../src/adapters/http/run-events.js';
import { DomainError } from '../../src/contracts/index.js';

it('T06-C02 reconnects with Last-Event-ID and delivers only entries after the cursor', async () => {
  const frames: RunEvent[] = [];
  const append = (type: string) => frames.push({
    v: 1, eventId: `event-${frames.length + 1}`, seq: frames.length + 1, runId: 'fixture', type,
    at: '2026-11-30T00:00:00Z', attempt: 1, traceId: 'trace', spanId: 'step', origin: 'process', data: {},
  });
  append('run.queued');
  append('tool.started');
  append('tool.failed');
  let state: Run['state'] = 'running';
  const server = createServer((req, res) => {
    try {
      writeRunEvents(res, 'fixture', req.headers['last-event-id'], { events: (_, cursor) => ({
        run: { state: state as Run['state'], stateVersion: frames.length } as Run,
        events: frames.filter(event => event.seq > cursor),
      }) });
    } catch (error) {
      res.writeHead(error instanceof DomainError ? 422 : 500).end();
    }
  });
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
  const path = `http://127.0.0.1:${address.port}/events`;
  try {
    const controller = new AbortController();
    const first = await fetch(path, { signal: controller.signal });
    const reader = first.body!.getReader();
    const chunk = Buffer.from((await reader.read()).value!).toString('utf8');
    expect(chunk).toContain('id: 3\n');
    expect(chunk).toContain('tool.failed');
    controller.abort();
    append('tool.exited');
    append('run.succeeded');
    state = 'succeeded';
    const replay = await fetch(path, { headers: { 'Last-Event-ID': '3' } });
    const text = await replay.text();
    expect([...text.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1]))).toEqual([4, 5]);
    expect(text).toContain('event: close');
    expect((await fetch(path, { headers: { 'Last-Event-ID': '8' } })).status).toBe(422);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(ready => server.close(() => ready()));
  }
});
