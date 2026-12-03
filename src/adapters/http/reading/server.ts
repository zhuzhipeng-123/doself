import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import { DomainError, idSchema, parse } from '../../../contracts/index.js';
import { readingActionSchema, readingSectionSchema, wechatImportSchema } from '../../../contracts/reading.js';
import type { ReadingHttpPort } from '../../../contracts/reading.js';
import { capabilityKindSchema } from '../../../contracts/capabilities.js';
import { commandSchema, replySchema } from '../../../contracts/control.js';
import { memoryChangeSchema } from '../../../contracts/memory.js';
import { contextConfigureSchema, contextRestoreSchema, contextRevisionSchema } from '../../../contracts/context.js';
import { briefingFeedbackSchema, offerProbeSchema } from '../../../contracts/briefing.js';
import type { BriefingKind } from '../../../contracts/briefing.js';
import { dreamDecisionSchema, dreamScopeSchema, dreamSettingsUpdateSchema } from '../../../contracts/dream.js';
import { studioDevelopSchema } from '../../../contracts/studio.js';
import { evolutionPlanActivationSchema, runFeedbackInputSchema } from '../../../contracts/evolution.js';
import { agentCreateSchema, agentUpdateSchema } from '../../../contracts/agent-task.js';
import { plannerStartSchema } from '../../../contracts/tasks.js';
import { channelClaimRequestSchema, channelEnabledSchema, channelIngressRequestSchema, channelNameSchema, channelRuntimeSchema,
  channelSettlementRequestSchema } from '../../../contracts/channel.js';
import type { ChannelName } from '../../../contracts/channel.js';
import { writeRunEvents } from '../run-events.js';

const statusByCode: Record<string, number> = {
  DENIED: 403, NOT_FOUND: 404, CONFLICT: 409, INVALID_INPUT: 422, MISSING_DEP: 503, TRANSIENT: 503,
};
const assetName = /^\/assets\/[a-zA-Z0-9._-]+\.(?:js|css)$/;
const revisionNumber = z.string().regex(/^\d+$/).transform(Number).pipe(contextRevisionSchema);
const interactionResponse = replySchema.omit({ interactionId: true, principal: true });
const cancelRequest = commandSchema.pick({ requestId: true, expectedRevision: true });
const headers = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function json(res: ServerResponse, code: number, data: unknown) {
  res.writeHead(code, { ...headers, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function body(req: IncomingMessage, max = 8192) {
  if (req.headers['content-type']?.split(';')[0]?.toLowerCase() !== 'application/json') {
    throw new DomainError('INVALID_INPUT', 'Expected JSON');
  }
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += chunk.length;
    if (size > max) {
      req.resume();
      throw new DomainError('INVALID_INPUT', 'Request is too large');
    }
    parts.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
  } catch {
    throw new DomainError('INVALID_INPUT', 'Invalid JSON');
  }
}

export async function serveReading(input: ReadingHttpPort | (() => Promise<ReadingHttpPort>), options: { port: number; webRoot: string;
  channelKeys?: Partial<Record<ChannelName, string>>;
  planner?: { id: string; key: string; taskIds: readonly string[] } }) {
  const index = await readFile(join(options.webRoot, 'index.html'));
  let app = typeof input === 'function' ? undefined : input;
  const server = createServer(async (req, res) => {
    try {
      if (!app) throw new DomainError('TRANSIENT', '本机服务正在启动', true);
      const address = server.address();
      const host = typeof address === 'object' && address ? `127.0.0.1:${address.port}` : '';
      if (req.headers.host !== host || !req.url?.startsWith('/') || req.url.startsWith('//')) {
        throw new DomainError('DENIED', 'Expected local host');
      }
      const origin = `http://${host}`;
      const url = new URL(req.url, origin);
      const route = url.pathname;
      const plannerTask = /^\/api\/v1\/planner\/tasks(?:\/([a-z0-9-]+)\/runs)?$/.exec(route);
      if (plannerTask) {
        const planner = options.planner;
        const expected = planner && Buffer.from(`Bearer ${planner.key}`);
        const submitted = Buffer.from(req.headers.authorization ?? '');
        if (!planner || !expected || expected.length !== submitted.length || !timingSafeEqual(expected, submitted)) {
          throw new DomainError('DENIED', '本机规划器授权无效');
        }
        const id = plannerTask[1];
        if (id && !planner.taskIds.includes(id)) throw new DomainError('DENIED', '任务未授权给该规划器');
        if (req.method === 'GET' && !id) return json(res, 200, { items: app.planner.list(planner.taskIds) });
        if (req.method === 'POST' && id) return json(res, 202, app.planner.start(planner.id, id, parse(plannerStartSchema, await body(req))));
      }
      const bridge = /^\/api\/v1\/channels\/([a-z][a-z0-9-]{0,39})\/(runtime|inbound|outbox\/claim|outbox\/([a-f0-9-]+)\/settle)$/.exec(route);
      if (req.method === 'POST' && bridge?.[1]) {
        const channel = parse(channelNameSchema, bridge[1]);
        const configured = options.channelKeys?.[channel];
        const authorization = req.headers.authorization ?? '';
        const expected = configured && Buffer.from(`Bearer ${configured}`);
        const submitted = Buffer.from(authorization);
        if (!expected || expected.length !== submitted.length || !timingSafeEqual(expected, submitted)) {
          throw new DomainError('DENIED', 'Channel bridge authorization failed');
        }
        if (bridge[2] === 'runtime') return json(res, 200, app.channels.reportRuntime(channel, parse(channelRuntimeSchema, await body(req))));
        if (bridge[2] === 'inbound') {
          const { sessionRef, message } = parse(channelIngressRequestSchema, await body(req, 20_000));
          return json(res, 202, app.channels.receive(channel, message, sessionRef));
        }
        if (bridge[2] === 'outbox/claim') {
          const { account, sessionRef } = parse(channelClaimRequestSchema, await body(req));
          return json(res, 200, { item: app.channels.claimDelivery(channel, account, sessionRef) ?? null });
        }
        if (bridge[3]) return json(res, 200, app.channels.settleDelivery(channel, bridge[3], parse(channelSettlementRequestSchema, await body(req))));
      }
      if (req.method === 'POST' && req.headers.origin !== origin) {
        throw new DomainError('DENIED', 'Request must come from the local DoSelf client');
      }
      const capability = /^\/api\/v1\/capabilities\/([a-z0-9.-]+(?:@|%40)\d+)(\/checks)?$/i.exec(route);
      const studio = /^\/api\/v1\/studio\/sessions\/([0-9a-f-]+)(?:\/(messages|candidates|develop|plan))?$/.exec(route);
      const change = /^\/api\/v1\/changes\/([0-9a-f-]+)\/(approve|rollback)$/.exec(route);
      const interaction = /^\/api\/v1\/interactions\/([a-zA-Z0-9_-]+)\/responses$/.exec(route);
      const memory = /^\/api\/v1\/memory\/([a-zA-Z0-9_-]+)(?:\/([a-f0-9-]+)\/revisions\/(\d+))?$/.exec(route);
      const context = /^\/api\/v1\/context\/([a-zA-Z0-9_-]+)(?:\/(history|diff|restore|revisions\/(\d+)|runs\/([a-f0-9-]+)))?$/.exec(route);
      const evolution = /^\/api\/v1\/evolution\/candidates\/([a-f0-9-]+)(\/evaluate)?$/.exec(route);
      const evolutionPlan = /^\/api\/v1\/evolution\/plans\/([a-z0-9-]+)$/.exec(route);
      const briefing = /^\/api\/v1\/briefings\/(news|offers)(\/runs)?$/.exec(route);
      const briefingFeedback = /^\/api\/v1\/briefings\/([a-f0-9-]+)\/feedback$/.exec(route);
      const channelSettings = /^\/api\/v1\/channels\/([a-z][a-z0-9-]{0,39})\/settings$/.exec(route);
      const taskManagement = /^\/api\/v1\/tasks\/([a-z0-9-]+)\/(runs|enabled|agent)$/.exec(route);
      const taskModel = /^\/api\/v1\/tasks\/([a-z0-9-]+)\/models$/.exec(route);
      const dreamScope = () => parse(dreamScopeSchema.optional(), url.searchParams.get('scope') ?? undefined);
      if (req.method === 'GET') {
        if (route === '/api/v1/overview') return json(res, 200, await app.overview());
        if (route === '/api/v1/models') return json(res, 200, { providers: app.modelPolicies.providers() });
        if (route === '/api/v1/dsh') return json(res, 200, await app.dshWeb.status());
        if (taskModel?.[1]) return json(res, 200, app.modelPolicies.read(taskModel[1]));
        if (route === '/api/v1/tasks') return json(res, 200, { items: app.tasks.list() });
        if (route === '/api/v1/channels') return json(res, 200, app.channels.status());
        if (route === '/api/v1/dream') return json(res, 200, { items: app.dream.list(dreamScope()) });
        if (route === '/api/v1/dream/settings') return json(res, 200, app.dream.settings(dreamScope()));
        if (briefing?.[1] && !briefing[2]) return json(res, 200,
          { items: app.briefings.list(briefing[1] as BriefingKind), probeReady: app.briefings.probeReady() });
        if (briefingFeedback?.[1]) return json(res, 200, { items: app.briefings.feedbackFor(briefingFeedback[1]) });
        if (memory?.[1] && memory[2] && memory[3]) return json(res, 200,
          app.memory.previous(memory[1], memory[2], parse(z.coerce.number().int().positive(), memory[3])));
        if (memory?.[1]) return json(res, 200, { items: app.memory.list(memory[1], url.searchParams.get('q')?.slice(0, 200) ?? ''),
          retriever: app.memoryRetriever });
        if (context?.[1]) {
          const taskId = context[1];
          const [, , operation, revision, runId] = context;
          if (!operation) return json(res, 200, app.context.current(taskId));
          if (operation === 'history') return json(res, 200, { items: app.context.history(taskId) });
          if (operation === 'diff') return json(res, 200, app.context.diff(taskId,
            parse(revisionNumber, url.searchParams.get('from')), parse(revisionNumber, url.searchParams.get('to'))));
          if (revision) return json(res, 200, app.context.read(taskId, parse(revisionNumber, revision)));
          if (runId) return json(res, 200, { items: app.context.snapshots(taskId, runId) });
        }
        if (evolution?.[1] && !evolution[2]) return json(res, 200, app.evolution.state(evolution[1]));
        if (route === '/api/v1/evolution/plans') return json(res, 200, { items: app.evolution.listPlans() });
        if (route === '/api/v1/interactions') return json(res, 200, { items: app.interactions() });
        if (route === '/api/v1/studio/targets') {
          return json(res, 200, { items: app.studio.targets(url.searchParams.get('q')?.slice(0, 200) ?? '') });
        }
        if (studio?.[1] && !studio[2]) return json(res, 200, app.studio.session(studio[1]));
        if (studio?.[1] && studio[2] === 'plan') return json(res, 200, { plan: app.studioAutomation.plan(studio[1]) });
        if (studio?.[1] && studio[2] === 'candidates') {
          const target = app.studio.session(studio[1]).target;
          const evolve = app.evolution;
          const items = target.kind === 'automation' ? app.studioAutomation.list(studio[1])
            .map(change => ({ ...change, evolution: evolve.state(change.id) })) : app.releases.list(studio[1]);
          return json(res, 200, { items });
        }
        if (route === '/api/v1/reading') return json(res, 200, app.view());
        if (route === '/api/v1/reading/wechat/accounts') return json(res, 200,
          { items: app.searchWechat(parse(z.string().trim().max(100), url.searchParams.get('q') ?? '')) });
        if (route === '/api/v1/capabilities') {
          const kind = url.searchParams.get('kind');
          const query = url.searchParams.get('q')?.slice(0, 200);
          return json(res, 200, { items: app.capabilities(kind ? parse(capabilityKindSchema, kind) : undefined, query) });
        }
        if (capability?.[1] && !capability[2]) {
          const id = decodeURIComponent(capability[1]);
          const entry = app.capabilities(undefined, id).find(item => item.id === id);
          if (!entry) throw new DomainError('NOT_FOUND', '能力不存在');
          return json(res, 200, entry);
        }
        const run = /^\/api\/v1\/runs\/([0-9a-f-]+)$/.exec(route);
        if (run?.[1]) return json(res, 200, app.evidence(run[1]));
        const events = /^\/api\/v1\/runs\/([0-9a-f-]+)\/events$/.exec(route);
        if (events?.[1]) return writeRunEvents(res, events[1], req.headers['last-event-id'] ?? url.searchParams.get('after'), app);
        if (route === '/' || route === '/reading' || route === '/dsh') {
          res.writeHead(200, { ...headers, ...(route === '/dsh' && {
            'content-security-policy': headers['content-security-policy'] + `; frame-src ${app.dshWeb.origin}`,
          }), 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(index);
        }
        if (assetName.test(route) && !route.includes('..')) {
          let asset: Buffer;
          try {
            asset = await readFile(join(options.webRoot, route.slice(1)));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new DomainError('NOT_FOUND', 'Asset not found');
            throw error;
          }
          const type = route.endsWith('.css') ? 'text/css' : 'text/javascript';
          res.writeHead(200, { ...headers, 'content-type': `${type}; charset=utf-8`, 'cache-control': 'public,max-age=3600' });
          return res.end(asset);
        }
      }
      if (req.method === 'POST') {
        if (route === '/api/v1/dsh') return json(res, 200, await app.dshWeb.start());
        if (taskModel?.[1]) return json(res, 200, app.modelPolicies.update(taskModel[1], await body(req)));
        if (context?.[1] && !context[2]) {
          return json(res, 200, app.context.configure(context[1], parse(contextConfigureSchema, await body(req, 131_072))));
        }
        if (context?.[1] && context[2] === 'restore') {
          return json(res, 200, app.context.restore(context[1], parse(contextRestoreSchema, await body(req))));
        }
        if (evolution?.[1] && evolution[2]) {
          return json(res, 200, { evidence: await app.evolution.prepare(evolution[1]) ?? null });
        }
        if (evolutionPlan?.[1]) return json(res, 200,
          app.evolution.setPlanActivation(evolutionPlan[1], parse(evolutionPlanActivationSchema, await body(req))));
        if (channelSettings?.[1]) return json(res, 200, app.channels.setEnabled(parse(channelNameSchema, channelSettings[1]),
          parse(channelEnabledSchema, await body(req)).enabled));
        if (route === '/api/v1/tasks/agent') return json(res, 201, app.tasks.createAgent(parse(agentCreateSchema, await body(req, 16_384))));
        if (taskManagement?.[1] && taskManagement[2] === 'agent') {
          return json(res, 200, app.tasks.updateAgent(taskManagement[1], parse(agentUpdateSchema, await body(req, 16_384))));
        }
        if (taskManagement?.[1] && taskManagement[2] === 'enabled') {
          const { enabled } = parse(z.strictObject({ enabled: z.boolean() }), await body(req));
          return json(res, 200, app.tasks.setEnabled(taskManagement[1], enabled));
        }
        if (taskManagement?.[1] && taskManagement[2] === 'runs') return json(res, 202,
          app.tasks.start(taskManagement[1], parse(idSchema, req.headers['idempotency-key'])));
        if (route === '/api/v1/dream/runs') return json(res, 202, app.dream.start(parse(idSchema, req.headers['idempotency-key']), dreamScope()));
        if (route === '/api/v1/dream/settings') return json(res, 200, app.dream.configure(parse(dreamSettingsUpdateSchema, await body(req))));
        if (route === '/api/v1/dream/decisions') return json(res, 200, app.dream.decide(parse(dreamDecisionSchema, await body(req))));
        if (briefing?.[1] === 'offers' && briefing[2]) return json(res, 202,
          app.briefings.start('offers', parse(idSchema, req.headers['idempotency-key'])));
        if (route === '/api/v1/briefings/feedback') return json(res, 201, app.briefings.feedback(parse(briefingFeedbackSchema, await body(req))));
        if (route === '/api/v1/briefings/offers/probes') return json(res, 202, app.briefings.probe(parse(offerProbeSchema, await body(req))));
        if (memory?.[1] && !memory[2]) return json(res, 200, app.memory.change(memory[1], parse(memoryChangeSchema, await body(req, 64_000))));
        const cancel = /^\/api\/v1\/runs\/([0-9a-f-]+)\/cancel$/.exec(route);
        if (cancel?.[1]) return json(res, 200, app.cancel(cancel[1], parse(cancelRequest, await body(req))));
        const feedback = /^\/api\/v1\/runs\/([0-9a-f-]+)\/feedback$/.exec(route);
        if (feedback?.[1]) return json(res, 201, app.saveFeedback(feedback[1], parse(runFeedbackInputSchema, await body(req))));
        if (interaction?.[1]) return json(res, 200, app.respond(interaction[1], parse(interactionResponse, await body(req))));
        if (route === '/api/v1/studio/sessions') return json(res, 201, app.studio.create(await body(req)));
        if (route === '/api/v1/studio/drafts') return json(res, 201, app.studio.createDraft(await body(req)));
        if (studio?.[1] && studio[2] === 'messages') return json(res, 200, app.studio.append(studio[1], await body(req)));
        if (studio?.[1] && studio[2] === 'develop') return json(res, 202,
          await app.development.develop(studio[1], parse(studioDevelopSchema, await body(req))));
        if (studio?.[1] && studio[2] === 'candidates') {
          const target = app.studio.session(studio[1]).target;
          return json(res, 201, target.kind === 'automation'
            ? await app.studioAutomation.prepare(studio[1], await body(req, 32_768))
            : await app.development.prepareCandidate(studio[1], await body(req)));
        }
        if (change?.[1] && (change[2] === 'approve' || change[2] === 'rollback')) {
          const releases = app.studioAutomation.has(change[1]) ? app.studioAutomation : app.releases;
          return json(res, 200, releases[change[2]](change[1], await body(req)));
        }
        if (capability?.[1] && capability[2]) {
          return json(res, 202, app.checkCapability(decodeURIComponent(capability[1]), parse(idSchema, req.headers['idempotency-key'])));
        }
        if (route === '/api/v1/reading/actions') {
          app.update(parse(readingActionSchema, await body(req)));
          return json(res, 200, { saved: true });
        }
        if (route === '/api/v1/reading/links') {
          const { url: input, title, section } = parse(z.strictObject({
            url: z.string().min(1).max(4000), title: z.string().trim().max(500).optional(), section: readingSectionSchema.optional(),
          }), await body(req));
          app.add(input, title, section);
          return json(res, 201, { saved: true });
        }
        if (route === '/api/v1/reading/wechat/accounts') return json(res, 200,
          await app.importWechat(parse(wechatImportSchema, await body(req))));
      }
      throw new DomainError('NOT_FOUND', 'Route not found');
    } catch (error) {
      if (error instanceof DomainError) {
        return json(res, statusByCode[error.code] ?? 500,
          { code: error.code, retryable: error.retryable, sanitizedMessage: error.sanitizedMessage });
      }
      console.error('HTTP request failed:', error);
      return json(res, 500, { code: 'INTERNAL', sanitizedMessage: '本机服务暂时无法处理请求' });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  try {
    if (typeof input === 'function') app = await input();
  } catch (error) {
    await new Promise<void>(resolve => server.close(() => resolve()));
    throw error;
  }
  return server;
}
