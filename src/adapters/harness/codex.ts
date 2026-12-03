import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { DomainError } from '../../contracts/index.js';
import { runBoundedProcess } from '../process/bounded.js';

export async function runCodexReadOnly(input: { executable: string; cwd: string; home: string; model: string;
  prompt: string; sessionId?: string; timeoutMs: number; signal?: AbortSignal;
  provider?: { baseUrl: string; token: string } }) {
  if (![input.executable, input.cwd, input.home].every(isAbsolute) || !/^[a-zA-Z0-9._-]+$/.test(input.model) ||
      (input.sessionId && !/^[a-zA-Z0-9-]{12,100}$/.test(input.sessionId))) {
    throw new DomainError('INVALID_INPUT', 'Codex requires an isolated absolute workspace and a valid native session');
  }
  const flags = ['--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--model', input.model];
  const providerFlags = input.provider ? configureLocalProvider(input.provider.baseUrl) : [];
  const args = input.sessionId ? ['exec', ...flags, 'resume', input.sessionId, '-'] : ['exec', ...flags, '-'];
  const env = Object.fromEntries(['PATH', 'SystemRoot', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA'].map(name => [name, process.env[name]]));
  const processResult = await runBoundedProcess(input.executable, [...providerFlags, ...args], {
    cwd: input.cwd, env: { ...env, CODEX_HOME: input.home,
      ...(input.provider && { DOSELF_NATIVE_RELAY_TOKEN: input.provider.token }) }, input: input.prompt,
    timeoutMs: input.timeoutMs, signal: input.signal, maxBytes: 2 * 1024 * 1024,
  });
  const events: Array<{ seq: number; type: string; itemType?: string; evidence: string }> = [];
  let sessionId: string | undefined;
  let reply: string | undefined;
  let completed = false;
  let usage: { input: number; output: number } | undefined;
  for (const line of processResult.stdout.split(/\r?\n/).filter(Boolean)) {
    let frame;
    try { frame = JSON.parse(line); }
    catch { throw new DomainError('INCOMPATIBLE', 'Unexpected Codex JSONL record'); }
    if (typeof frame?.type !== 'string') throw new DomainError('INCOMPATIBLE', 'Codex event type missing');
    if (frame.type === 'thread.started' && typeof frame.thread_id === 'string') sessionId = frame.thread_id;
    if (frame.type === 'item.completed' && frame.item?.type === 'agent_message' && typeof frame.item.text === 'string') reply = frame.item.text;
    if (frame.type === 'turn.completed') {
      completed = true;
      if (Number.isSafeInteger(frame.usage?.input_tokens) && Number.isSafeInteger(frame.usage?.output_tokens)) {
        usage = { input: frame.usage.input_tokens, output: frame.usage.output_tokens };
      }
    }
    events.push({ seq: events.length + 1, type: frame.type, itemType: typeof frame.item?.type === 'string' ? frame.item.type : undefined,
      evidence: createHash('sha256').update(line).digest('hex') });
  }
  if (!sessionId || (input.sessionId && input.sessionId !== sessionId) || !completed || processResult.exitCode !== 0) {
    throw new DomainError('INCOMPATIBLE', 'Codex did not record a successful native turn');
  }
  return { adapter: 'codex' as const, sessionId, completed, usage: usage ?? null, reply, events, exitCode: processResult.exitCode };
}

function configureLocalProvider(baseUrl: string) {
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/v1' ||
      url.username || url.password || url.search || url.hash) throw new DomainError('DENIED', 'Codex requires the local DoSelf model relay');
  return [
    '-c', 'approval_policy="never"',
    '-c', 'web_search="disabled"',
    '-c', 'check_for_update_on_startup=false',
    '-c', 'analytics.enabled=false',
    '-c', 'feedback.enabled=false',
    '-c', 'features.apps=false',
    '-c', 'features.plugins=false',
    '-c', 'model_provider="doself_local"',
    '-c', 'model_providers.doself_local.name="DoSelf bounded relay"',
    '-c', `model_providers.doself_local.base_url=${JSON.stringify(baseUrl)}`,
    '-c', 'model_providers.doself_local.env_key="DOSELF_NATIVE_RELAY_TOKEN"',
    '-c', 'model_providers.doself_local.wire_api="responses"',
    '-c', 'model_providers.doself_local.requires_openai_auth=false',
    '-c', 'model_providers.doself_local.supports_websockets=false',
    '-c', 'model_providers.doself_local.request_max_retries=0',
    '-c', 'model_providers.doself_local.stream_max_retries=0',
  ];
}
