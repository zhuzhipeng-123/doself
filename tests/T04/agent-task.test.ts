import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { agentModelSchema, modelCatalogSchema } from '../../src/adapters/models/openai-chat.js';
import { createReadingApp } from '../../src/bootstrap/reading.js';

const taskId = 'fixture-agent';
const title = 'Fixture agent';
const model = agentModelSchema.parse({ connection: { provider: 'fixture', model: 'agent', credentialEnv: 'DOSELF_AGENT_FIXTURE_KEY',
  endpoint: 'https://agent-fixture.invalid/chat', budgetId: 'agent-fixture', authorizedTotalUnits: 2400,
  guaranteedMaxUnits: 1000, maxOutputTokens: 100 }, authorizedTaskIds: [taskId] });

it('T04-C02 Agent reuses the budget and provider receipt, freezes revisions, and never repeats an uncertain request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'doself-agent-fixture-'));
  const options = { filename: join(directory, 'agent.sqlite'), lockDigest: 'agent-fixture' };
  let app = await createReadingApp(options);
  const first = Promise.withResolvers<Response>();
  const send = vi.fn<typeof fetch>(async (input, init) => {
    expect(input).toBe(model.connection.endpoint);
    const body = JSON.parse(String(init?.body));
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].content).not.toContain('unshared-context');
    if (body.messages[0].content.endsWith('insured prompt')) return first.promise;
    expect(body.messages[0].content).toMatch(/revised prompt$/);
    throw new Error('fixture connection dropped after sending');
  });
  try {
    expect(app.tasks.createAgent({ taskId, title, instruction: 'insured prompt' })).toMatchObject({ agent: { ready: false } });
    expect(() => app.tasks.createAgent({ taskId: 'reading', title, instruction: 'protected' }))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    app.tasks.createAgent({ taskId: 'unauthorized-agent', title, instruction: 'other task' });
    expect(() => app.tasks.start(taskId, 'no-config')).toThrow(expect.objectContaining({ code: 'DENIED' }));
    expect(app.tasks.list().find(item => item.task.id === taskId)?.recent).toEqual([]);
    app.context.configure(taskId, { expectedRevision: 0, reason: 'provider boundary',
      modules: [{ id: 'internal', source: 'test', body: 'unshared-context', enabled: true, required: false }] });

    vi.stubEnv(model.connection.credentialEnv, 'fixture-key');
    vi.stubGlobal('fetch', send);
    await app.close();
    app = await createReadingApp({ ...options, agentModel: model });
    expect(() => app.tasks.start('unauthorized-agent', 'unauthorized')).toThrow(expect.objectContaining({ code: 'DENIED' }));
    expect(() => app.tasks.updateAgent('studio-development', { expectedRevision: 1, title, instruction: 'protected' }))
      .toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    const old = app.tasks.start(taskId, 'first').run;
    expect(() => app.saveFeedback(old.id, { kind: 'negative', requestId: 'too-early' })).toThrow(expect.objectContaining({ code: 'DENIED' }));
    expect(app.tasks.start(taskId, 'first')).toMatchObject({ disposition: 'duplicate', run: { id: old.id } });
    expect(app.tasks.updateAgent(taskId, { expectedRevision: 1, title, instruction: 'revised prompt' }).task.revision).toBe(2);
    expect(() => app.tasks.updateAgent(taskId, { expectedRevision: 1, title, instruction: 'stale' }))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    const next = app.tasks.start(taskId, 'second').run;
    first.resolve(Response.json({ id: 'receipt-one', model: model.connection.model,
      choices: [{ message: { content: JSON.stringify({ answer: 'local answer' }) } }] }));
    await app.idle();
    const completed = app.evidence(old.id);
    expect(completed).toMatchObject({ run: { state: 'succeeded', modelCalls: 1, revision: 1 },
      agent: { execution: { harness: 'direct' }, reply: { answer: 'local answer' } } });
    expect(completed.events.find(event => event.origin === 'provider')).toMatchObject({ evidenceRef: expect.stringMatching(/^[a-f0-9]{64}$/),
      data: { usageTokens: null, cost: null } });
    const snapshot = app.context.snapshots(taskId, old.id)[0];
    expect(snapshot).toMatchObject({ revision: 1, snapshot: { transport: 'unknown',
      omitted: [{ id: 'configured:internal', reason: 'authorization' }] } });
    expect(completed.events.find(event => event.origin === 'provider')?.data.contextRef).toBe(snapshot?.digest);
    expect(app.evidence(next.id)).toMatchObject({ run: { state: 'waiting_user', modelCalls: 1, revision: 2,
      reason: 'RECONCILIATION_REQUIRED' }, agent: { reply: null } });

    await app.close();
    app = await createReadingApp(options);
    app.start();
    await app.idle();
    expect(app.evidence(old.id)).toEqual(completed);
    expect(app.evidence(next.id).run.reason).toBe('RECONCILIATION_REQUIRED');
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    first.resolve(new Response(null, { status: 403 }));
    await app.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('routes each task to an authorized provider and exact model without sending deterministic work', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'doself-model-routing-'));
  const profile = (provider: 'deepseek' | 'agnes', model: string) => ({ connection: {
    provider, model, credentialEnv: `DOSELF_ROUTING_${provider.toUpperCase()}`, budgetId: model,
    authorizedTotalUnits: 4800, guaranteedMaxUnits: 1000, maxOutputTokens: 100,
  }, authorizedTaskIds: [taskId] });
  const modelCatalog = modelCatalogSchema.parse({ defaultProvider: 'deepseek', profiles: [
    profile('deepseek', 'deepseek-chat'), profile('agnes', 'agnes-first'), profile('agnes', 'agnes-3.0-flash'),
  ] });
  const options = { filename: join(directory, 'routing.sqlite'), lockDigest: 'routing-fixture', modelCatalog,
    sources: [{ id: 'routing-feed', name: 'Routing fixture', url: 'https://routing.invalid' }],
    collect: async () => ({ status: 'empty' as const, items: [], hash: 'empty', httpStatus: 200, exitCode: 0, error: null }) };
  vi.stubEnv('DOSELF_ROUTING_DEEPSEEK', 'route-deepseek');
  vi.stubEnv('DOSELF_ROUTING_AGNES', 'route-agnes');
  let reportedAgnesModel = 'agnes-3.0-flash-angel';
  const sent = vi.fn<typeof fetch>(async (input, init) => {
    const endpoint = new URL(String(input));
    const { model } = JSON.parse(String(init?.body));
    expect(init?.headers).toMatchObject({ Authorization: endpoint.hostname === 'api.deepseek.com'
      ? 'Bearer route-deepseek' : 'Bearer route-agnes' });
    return Response.json({ id: `${model}-fixture`, model: model === 'agnes-3.0-flash' ? reportedAgnesModel : model,
      choices: [{ message: { content: '{"answer":"ok"}' } }],
      usage: { total_tokens: 25, prompt_tokens: 19, completion_tokens: 6 } });
  });
  vi.stubGlobal('fetch', sent);
  let app: Awaited<ReturnType<typeof createReadingApp>> | undefined;
  try {
    app = await createReadingApp(options);
    app.tasks.createAgent({ taskId, title, instruction: 'choose the model' });
    app.tasks.createAgent({ taskId: 'unauthorized-agent', title, instruction: 'other task' });
    const start = (key: string) => app!.tasks.start(taskId, key).run.id;
    const auto = { revision: 0, allowed: ['deepseek', 'agnes'], preferred: null, frequency: 'high' };
    app.modelPolicies.update(taskId, auto);
    const high = start('high');
    await app.idle();
    expect(app.evidence(high)).toMatchObject({ run: { state: 'succeeded', modelCalls: 1 },
      agent: { execution: { provider: 'deepseek', model: 'deepseek-chat', modelPolicyRevision: 1 } } });
    expect(() => app!.modelPolicies.update(taskId, auto)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    const exact = app.modelPolicies.update(taskId, { ...auto, revision: 1, preferred: 'agnes', preferredModel: 'agnes-3.0-flash',
      models: { agnes: ['agnes-3.0-flash'] } });
    const preferred = start('preferred');
    await app.idle();
    expect(app.evidence(preferred)).toMatchObject({ run: { state: 'succeeded', modelCalls: 1 },
      agent: { execution: { provider: 'agnes', model: 'agnes-3.0-flash', modelPolicyRevision: 2 } } });
    expect(app.evidence(preferred).events.find(event => event.origin === 'provider')?.data)
      .toMatchObject({ model: 'agnes-3.0-flash', reportedModel: 'agnes-3.0-flash-angel', usageTokens: 25 });
    reportedAgnesModel = 'agnes-3.0-flash-unknown';
    const unexpected = start('unknown-response-model');
    await app.idle();
    expect(app.evidence(unexpected)).toMatchObject({ run: { state: 'waiting_user', modelCalls: 1, reason: 'RECONCILIATION_REQUIRED' },
      agent: { reply: null } });
    expect(app.evidence(unexpected).events.at(-1)?.data)
      .toMatchObject({ code: 'INCOMPATIBLE', requestedModel: 'agnes-3.0-flash', reportedModel: 'agnes-3.0-flash-unknown' });
    app.modelPolicies.update('reading', { ...auto, preferred: 'agnes' });
    const reading = app.run('reading-stays-local').run.id;
    await app.idle();
    expect(app.evidence(reading).run.modelCalls).toBe(0);
    expect(() => app!.tasks.start('unauthorized-agent', 'blocked')).toThrow(expect.objectContaining({ code: 'DENIED' }));
    vi.stubEnv('DOSELF_ROUTING_AGNES', '');
    expect(() => start('explicit-no-fallback')).toThrow(expect.objectContaining({ code: 'DENIED' }));
    expect(sent.mock.calls.map(([endpoint]) => endpoint)).toEqual([
      'https://api.deepseek.com/chat/completions', 'https://apihub.agnes-ai.com/v1/chat/completions',
      'https://apihub.agnes-ai.com/v1/chat/completions',
    ]);
    await app.close();
    app = await createReadingApp(options);
    expect(app.modelPolicies.read(taskId)).toEqual(exact);
    app.modelPolicies.update(taskId, { ...auto, revision: exact.revision, frequency: 'low' });
    const available = start('automatic-without-agnes-credential');
    await app.idle();
    expect(app.evidence(available)).toMatchObject({ run: { state: 'succeeded', modelCalls: 1 },
      agent: { execution: { provider: 'deepseek', model: 'deepseek-chat', modelPolicyRevision: 3 } } });
    expect(sent).toHaveBeenCalledTimes(4);
  } finally {
    await app?.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});
