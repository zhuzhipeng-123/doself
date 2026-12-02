import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { DomainError } from '../../contracts/index.js';
import type { InferenceReceipt } from '../../contracts/execution.js';
import { runCodexReadOnly } from './codex.js';

const nativeModel = 'doself-policy';
const bodyLimit = 256 * 1024;

export async function runCodexPolicy(options: { executable: string; directory: string; prompt: string; sessionId?: string },
                                     infer: () => Promise<InferenceReceipt>) {
  if (!isAbsolute(options.executable) || !isAbsolute(options.directory)) throw new DomainError('INVALID_INPUT', 'Codex requires absolute paths');
  const home = join(options.directory, 'codex-home');
  const cwd = join(options.directory, 'work');
  await Promise.all([mkdir(home, { recursive: true }), mkdir(cwd, { recursive: true })]);
  if (home !== await realpath(home) || cwd !== await realpath(cwd)) throw new DomainError('DENIED', 'Codex harness paths must be ordinary directories');

  const token = randomUUID();
  let call: Promise<InferenceReceipt> | undefined;
  let dispatchError: unknown;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses' || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403).end();
      return;
    }
    if (call) { res.writeHead(409).end(); return; }
    let size = 0;
    try {
      for await (const piece of req.iterator({ destroyOnReturn: false })) {
        size += Buffer.isBuffer(piece) ? piece.length : Buffer.byteLength(String(piece));
        if (size > bodyLimit) { res.writeHead(413).end(); req.resume(); return; }
      }
      if (call) { res.writeHead(409).end(); return; }
      call = Promise.resolve().then(infer);
      const result = await call;
      sendResult(res, result);
    } catch (error) {
      dispatchError = error;
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  server.requestTimeout = 3000;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  try {
    if (!address || typeof address === 'string') throw new DomainError('TRANSIENT', 'Codex relay unavailable');
    let native;
    try {
      native = await runCodexReadOnly({ executable: options.executable, cwd, home, model: nativeModel,
        prompt: options.prompt, sessionId: options.sessionId, timeoutMs: 32_000,
        provider: { baseUrl: `http://127.0.0.1:${address.port}/v1`, token } });
    } catch (error) {
      await call?.catch(() => undefined);
      throw dispatchError ?? error;
    }
    if (dispatchError) throw dispatchError;
    if (!call || !native.reply) throw new DomainError('INCOMPATIBLE', 'Codex native policy turn has no model response');
    const result = await call;
    if (JSON.stringify(result.json) !== native.reply.trim()) throw new DomainError('CONFLICT', 'Codex turn differs from the recorded model response');
    return { inference: result, sessionId: native.sessionId, exitCode: native.exitCode, events: native.events,
      evidence: createHash('sha256').update(JSON.stringify(native.events)).digest('hex') };
  } finally {
    server.closeAllConnections();
    await new Promise<void>(ready => server.close(() => ready()));
  }
}

function sendResult(res: ServerResponse, result: InferenceReceipt) {
  const responseId = `resp_${randomUUID().replaceAll('-', '')}`;
  const itemId = `msg_${randomUUID().replaceAll('-', '')}`;
  const text = JSON.stringify(result.json);
  const part = { type: 'output_text', text, annotations: [] };
  const item = { id: itemId, type: 'message', role: 'assistant', status: 'completed', content: [part] };
  const response = { id: responseId, object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'in_progress',
    model: nativeModel, error: null, incomplete_details: null, output: [], usage: null };
  const index = { output_index: 0, content_index: 0, item_id: itemId };
  const events = [
    { type: 'response.created', response },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', ...index, part: { ...part, text: '' } },
    { type: 'response.output_text.delta', ...index, delta: text, logprobs: [] },
    { type: 'response.output_text.done', ...index, text, logprobs: [] },
    { type: 'response.content_part.done', ...index, part },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { ...response, status: 'completed', output: [item] } },
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
  for (const [sequence, event] of events.entries()) {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: sequence })}\n\n`);
  }
  res.end();
}
