import type { ServerResponse } from 'node:http';
import type { ReadingHttpPort } from '../../contracts/reading.js';
import { DomainError } from '../../contracts/index.js';

const terminal = new Set(['succeeded', 'failed', 'cancelled']);

export function writeRunEvents(res: ServerResponse, id: string, cursor: unknown, port: Pick<ReadingHttpPort, 'events'>) {
  const raw = cursor ?? '0';
  if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new DomainError('INVALID_INPUT', 'Invalid run event cursor');
  }
  let seq = Number(raw);
  const initial = port.events(id, seq);
  if (seq > initial.run.stateVersion) throw new DomainError('INVALID_INPUT', 'Run event cursor is ahead of the log');
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'connection': 'keep-alive' });
  res.flushHeaders();
  const timeout = setTimeout(() => res.end(), 25_000);
  const poll = setInterval(() => {
    try {
      deliver(port.events(id, seq));
    } catch {
      res.end();
    }
  }, 500);
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 12_000);
  res.on('close', () => {
    clearInterval(poll);
    clearInterval(heartbeat);
    clearTimeout(timeout);
  });
  function deliver(snapshot: ReturnType<ReadingHttpPort['events']>) {
    for (const event of snapshot.events) {
      if (event.seq <= seq) continue;
      seq = event.seq;
      if (!res.write(`id: ${seq}\nevent: run-event\ndata: ${JSON.stringify(event)}\n\n`)) {
        // The client can resume from the last event it actually received.
        res.end();
        return;
      }
    }
    if (terminal.has(snapshot.run.state)) res.end('event: close\ndata: {}\n\n');
  }
  deliver(initial);
}
