import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { ReadingHttpPort, ReadingView } from '../contracts/reading.js';
import type { Run } from '../contracts/control.js';
import { backupDatabase, restoreDatabase } from '../adapters/backup/sqlite.js';
import { recordWindowsSandboxReadiness } from '../adapters/windows/readiness.js';

const usage = `
DoSelf CLI
  reading list [--section latest|saved|later|runs]
  reading run [--wait]
  reading add <original-url> [--title <title>] [--wechat]
  reading wechat-search [keyword]
  reading wechat-import <article-url> [--account <name>] [--title <title>]
  reading save|later|read <artifactId> <itemKey> [--undo]
  tasks list
  tasks create-agent <json-file>
  tasks update-agent <taskId> <json-file>
  tasks models <taskId>
  tasks set-models <taskId> <json-file>
  tasks run <taskId> [--wait]
  run get <runId>
  run feedback <runId> <positive|negative|correction> [--note <text>]
  evolution list
  evolution enable|disable <taskId> <revision>
  capabilities list [--kind cli|skill|step] [--query <keyword>]
  capabilities get <capabilityId>
  capabilities check <capabilityId> [--wait]
  backup create <archive-directory> [--include-channel-spools]
  backup restore <archive-directory> <new-data-directory>
  sandbox readiness <launcher-executable> <new-evidence-file>

Run "npm run start" first. DOSELF_PORT overrides port 4786.
`.trim();

const waitComplete = new Set<Run['state']>(['succeeded', 'failed', 'cancelled', 'paused', 'waiting_user']);

export async function runCli(args: string[], endpoint = `http://127.0.0.1:${process.env.DOSELF_PORT ?? 4786}`): Promise<unknown> {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' }, wait: { type: 'boolean' },
      section: { type: 'string' }, title: { type: 'string' }, wechat: { type: 'boolean' }, account: { type: 'string' },
      undo: { type: 'boolean' }, kind: { type: 'string' }, query: { type: 'string' },
      note: { type: 'string' },
      'include-channel-spools': { type: 'boolean' },
    },
  });
  if (values.help || positionals.length === 0) return usage;
  const [group, action, first, second, ...extra] = positionals;
  if (extra.length) throw new Error(usage);
  if (group === 'backup') {
    if (action === 'create' && first && !second) {
      const spools = [];
      if (values['include-channel-spools']) {
        const feishu = process.env.DOSELF_FEISHU_SPOOL;
        const weixin = process.env.DOSELF_WEIXIN_SPOOL_FILE ?? (process.env.DOSELF_WEIXIN_SPOOL && join(process.env.DOSELF_WEIXIN_SPOOL, 'bridge.sqlite'));
        if (feishu) spools.push({ name: 'feishu-spool.sqlite' as const, source: feishu });
        if (weixin) spools.push({ name: 'weixin-spool.sqlite' as const, source: weixin });
        if (!spools.length) throw new Error('Set the channel spool paths to include in this archive');
      }
      return backupDatabase(process.env.DOSELF_DB ?? 'data/doself.sqlite', first, spools);
    }
    if (action === 'restore' && first && second) return restoreDatabase(first, second);
    throw new Error(usage);
  }
  if (group === 'sandbox') {
    if (action === 'readiness' && first && second) return recordWindowsSandboxReadiness(first, second);
    throw new Error(usage);
  }

  const local = new URL(endpoint);
  if (local.protocol !== 'http:' || local.hostname !== '127.0.0.1' || local.username || local.password) {
    throw new Error('DoSelf requires a local loopback endpoint');
  }
  const origin = local.origin;
  async function request<T = unknown>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const headers = new Headers();
    if (method === 'POST') {
      headers.set('Origin', origin);
      headers.set('Idempotency-Key', randomUUID());
      if (body !== undefined) headers.set('Content-Type', 'application/json');
    }
    let response: Response;
    try {
      response = await fetch(new URL(path, origin), {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error', signal: AbortSignal.timeout(8_000),
      });
    } catch (error) {
      throw new Error(`Cannot reach local DoSelf at ${origin}. Start it with npm run start.`, { cause: error });
    }
    const result = await response.json();
    if (!response.ok) throw new Error(`${result.code ?? response.status}: ${result.sanitizedMessage ?? 'Request failed'}`);
    return result as T;
  }

  async function waitFor(result: { run: Run }, untilRunDeadline = false) {
    if (!values.wait) return result;
    const deadline = untilRunDeadline && result.run.deadline
      ? Math.max(Date.now() + 5_000, Date.parse(result.run.deadline) + 4_000) : Date.now() + 35_000;
    while (Date.now() < deadline) {
      const details = await request<ReturnType<ReadingHttpPort['evidence']>>(`/api/v1/runs/${result.run.id}`);
      if (waitComplete.has(details.run.state)) return details;
      await delay(500);
    }
    throw new Error(`Run ${result.run.id} is still active. Use run get to inspect it.`);
  }

  if (group === 'reading') {
    if (action === 'list' && !first) {
      const view = await request<ReadingView>('/api/v1/reading');
      switch (values.section ?? 'latest') {
        case 'latest': return { edition: view.latest, sections: view.sections, manualWechat: view.manualWechat, sources: view.sources };
        case 'saved': return { items: view.saved };
        case 'later': return { items: view.later, reminders: view.reminders };
        case 'runs': return { items: view.runs };
        default: throw new Error('Unknown reading section');
      }
    }
    if (action === 'run' && !first) return waitFor(await request('/api/v1/tasks/reading/runs', 'POST'));
    if (action === 'wechat-search' && !second) {
      return request('/api/v1/reading/wechat/accounts?' + new URLSearchParams({ q: first ?? '' }));
    }
    if (action === 'wechat-import' && first && !second) {
      return request('/api/v1/reading/wechat/accounts', 'POST', { url: first, name: values.account, title: values.title });
    }
    if (action === 'add' && first && !second) {
      return request('/api/v1/reading/links', 'POST', {
        url: first, title: values.title, section: values.wechat ? 'wechat' : undefined,
      });
    }
    if ((action === 'save' || action === 'later' || action === 'read') && first && second) {
      return request('/api/v1/reading/actions', 'POST', {
        artifactId: first, itemKey: second, action: action === 'later' ? 'readLater' : action, value: !values.undo,
      });
    }
  }
  if (group === 'tasks') {
    if (action === 'list' && !first) return request('/api/v1/tasks');
    if (action === 'create-agent' && first && !second) {
      return request('/api/v1/tasks/agent', 'POST', JSON.parse(await readFile(first, 'utf8')));
    }
    if (action === 'update-agent' && first && second) {
      return request(`/api/v1/tasks/${encodeURIComponent(first)}/agent`, 'POST', JSON.parse(await readFile(second, 'utf8')));
    }
    if (action === 'models' && first && !second) return request(`/api/v1/tasks/${encodeURIComponent(first)}/models`);
    if (action === 'set-models' && first && second) {
      return request(`/api/v1/tasks/${encodeURIComponent(first)}/models`, 'POST', JSON.parse(await readFile(second, 'utf8')));
    }
    if (action === 'run' && first && !second) {
      return waitFor(await request(`/api/v1/tasks/${encodeURIComponent(first)}/runs`, 'POST'), true);
    }
  }
  if (group === 'run' && action === 'get' && first && !second) return request(`/api/v1/runs/${encodeURIComponent(first)}`);
  if (group === 'run' && action === 'feedback' && first && second) {
    return request(`/api/v1/runs/${encodeURIComponent(first)}/feedback`, 'POST',
      { requestId: randomUUID(), kind: second, note: values.note });
  }
  if (group === 'evolution') {
    if (action === 'list' && !first) return request('/api/v1/evolution/plans');
    if ((action === 'enable' || action === 'disable') && first && second && /^\d+$/.test(second)) {
      return request(`/api/v1/evolution/plans/${encodeURIComponent(first)}`, 'POST',
        { revision: Number(second), enabled: action === 'enable' });
    }
  }
  if (group === 'capabilities') {
    if (action === 'list' && !first) {
      const search = new URLSearchParams();
      if (values.kind) search.set('kind', values.kind);
      if (values.query) search.set('q', values.query);
      return request(`/api/v1/capabilities?${search}`);
    }
    if (first && !second) {
      const route = `/api/v1/capabilities/${encodeURIComponent(first)}`;
      if (action === 'get') return request(route);
      if (action === 'check') return waitFor(await request(route + '/checks', 'POST'));
    }
  }
  throw new Error(usage);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    const result = await runCli(args);
    console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    if (args.includes('--wait') && result && typeof result === 'object' && 'run' in result &&
        (result.run as Run).state !== 'succeeded') process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
