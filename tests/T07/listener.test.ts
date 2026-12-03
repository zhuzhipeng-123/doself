import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { localChannelBridge } from '../../src/adapters/channels/bridge-client.js';
import { feishuCommand, feishuRoute, mapFeishuInbound } from '../../src/adapters/channels/feishu/inbound.js';
import { feishuListener } from '../../src/adapters/channels/feishu/listener.js';
import { sendFeishuDelivery } from '../../src/adapters/channels/feishu/send.js';
import { openChannelSpool } from '../../src/adapters/channels/spool.js';
import { serveReading } from '../../src/adapters/http/reading/server.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import type { OfferIssue } from '../../src/contracts/briefing.js';
import { Control } from '../../src/control/index.js';

const binding = { appId: 'app-A', tenantKey: 'tenant-A', openId: 'open-A', chatId: 'chat-A', principal: 'local' };
const bridgeKey = 'offline-feishu-test-bridge-key-at-least-32';
const instant = '2026-12-01T14:00:00Z';
const event = (id: string, text: string) => ({
  app_id: binding.appId, tenant_key: binding.tenantKey, event_id: `event-${id}`,
  sender: { sender_type: 'user', tenant_key: binding.tenantKey, sender_id: { open_id: binding.openId } },
  message: { message_id: `message-${id}`, chat_id: binding.chatId, chat_type: 'p2p', message_type: 'text',
    content: JSON.stringify({ text }) },
});

function sdkFixture() {
  let state = 'idle';
  let receive: ((event: unknown) => void) | undefined;
  const acknowledgements: string[] = [];
  return {
    state: () => state,
    start: vi.fn(async (handler: (event: unknown) => void) => { receive = handler; state = 'connected'; }),
    close: vi.fn(() => { state = 'idle'; }),
    disconnect() { state = 'reconnecting'; },
    reconnect() { state = 'connected'; },
    deliver(value: ReturnType<typeof event>) {
      if (!receive) throw new Error('No event dispatcher registered');
      receive(value);
      acknowledgements.push(value.event_id);
    },
    acknowledgements,
  };
}

function portOf(server: Server) {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
  return address.port;
}

const serve = (app: Awaited<ReturnType<typeof createReadingApp>>, port = 0) =>
  serveReading(app, { port, webRoot: 'web/reading', channelKeys: { feishu: bridgeKey } });
const closeHttp = (server: Server) => new Promise<void>(resolve => server.close(() => resolve()));
const eventually = (assertion: () => void) => vi.waitFor(assertion, { timeout: 8000, interval: 25 });

it('F02 rejects a SQLite spool write failure before acknowledging; a committed retry does not await a slow Run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-feishu-ingress-'));
  const filename = join(dir, 'bridge.sqlite');
  const spool = openChannelSpool(filename);
  const faults = new DatabaseSync(filename);
  const sdk = sdkFixture();
  const stop = new AbortController();
  const listener = feishuListener(binding, sdk, spool, stop.signal);
  const incoming = event('same', '开始阅读');
  const workerStarted = Promise.withResolvers<void>();
  const workerFinished = Promise.withResolvers<void>();
  let now = Date.parse(instant);
  let calls = 0;
  const app = await createReadingApp({ filename: join(dir, 'main.sqlite'), lockDigest: 'fixture', now: () => now,
    sources: [{ id: 'fixture', name: 'Fixture', url: 'https://example.com/rss' }], async collect() {
      calls++;
      workerStarted.resolve();
      await workerFinished.promise;
      return { items: [{ key: 'fixture', title: 'Fixture', url: 'https://example.com/article',
        excerpt: '', github: [], publishedAt: instant }], status: 'updated', hash: 'fixture', httpStatus: 200, exitCode: 0, error: null };
    },
  });
  const server = await serve(app);
  const bridge = localChannelBridge('feishu', `http://127.0.0.1:${portOf(server)}`, bridgeKey);
  try {
    const permission = await bridge.report(listener.status());
    listener.setAllowed(permission.enabled);
    faults.exec(`CREATE TRIGGER refuse_ingress BEFORE INSERT ON bridge_ingress
      BEGIN SELECT RAISE(FAIL, 'fixture SQLite write failure'); END;`);
    expect(() => sdk.deliver(incoming)).toThrow('Local message spool is unavailable');
    expect(sdk.acknowledgements).toEqual([]);
    expect(listener.status()).toMatchObject({ state: 'degraded', reason: 'spool-unavailable' });
    await bridge.report(listener.status());
    expect(spool.counts().pendingIngress).toBe(0);
    expect(app.channels.status().commands).toEqual([]);
    expect(calls).toBe(0);

    faults.exec('DROP TRIGGER refuse_ingress');
    const start = performance.now();
    sdk.deliver(incoming);
    expect(performance.now() - start).toBeLessThan(3000);
    expect(sdk.acknowledgements).toEqual([incoming.event_id]);
    expect(faults.prepare('SELECT count(*) AS n FROM bridge_ingress').get()).toEqual({ n: 1 });
    expect(listener.status()).toMatchObject({ state: 'ready', lastInboundAt: expect.any(String) });

    const command = spool.inbound()[0]!;
    const first = await bridge.accept(command);
    expect(first.duplicate).toBe(false);
    spool.finishInbound(command.eventRef);
    app.start();
    await workerStarted.promise;
    const running = app.channels.status().commands.find(value => value.id === first.id)!;
    expect(app.evidence(running.runId!).run).toMatchObject({ state: 'running' });
    sdk.deliver(incoming);
    expect(await bridge.accept(spool.inbound()[0]!)).toEqual({ ...first, duplicate: true });
    spool.finishInbound(command.eventRef);
    now += 10_000;
    expect(app.evidence(running.runId!).run).toMatchObject({ state: 'running' });
    expect(sdk.acknowledgements).toHaveLength(2);
    expect(calls).toBe(1);
    workerFinished.resolve();
    await app.idle();
    expect(app.evidence(running.runId!).run).toMatchObject({ state: 'succeeded' });
    expect(app.channels.status().commands).toEqual([expect.objectContaining({ id: first.id, runId: running.runId, replays: 1 })]);
  } finally {
    workerFinished.resolve();
    stop.abort();
    await listener.dispose();
    await closeHttp(server);
    await app.close();
    faults.close();
    spool.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('F03 leaves sibling approvals open and records explicit, ambiguous, unauthorized and expired outcomes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-feishu-approval-'));
  const filename = join(dir, 'main.sqlite');
  const route = feishuRoute(binding);
  const now = Date.parse(instant);
  const seed = new SqliteControlStore(filename);
  const targets = [{ artifactId: 'approval-artifact', itemKey: 'first', artifactRevision: 1 },
    { artifactId: 'approval-artifact', itemKey: 'second', artifactRevision: 1 },
    { artifactId: 'approval-artifact', itemKey: 'expired', artifactRevision: 1 }];
  const runIds: string[] = [];
  try {
    const control = new Control(seed, { now: () => now - 60_000 });
    const taskId = 'feishu-approval-fixture';
    control.createTask(taskId, { title: 'Approval fixture', kind: 'agent', timezone: 'Asia/Singapore',
      steps: [{ id: 'fixture', kind: 'harness', capability: 'fixture@1' }], modelBudget: 0 });
    for (const [index, target] of targets.entries()) {
      const id = `I${index + 1}`;
      const { run } = control.startRun({ taskId, triggerId: 'fixture', cause: 'test', principal: 'local', idempotencyKey: id, hop: 0 });
      runIds.push(run.id);
      control.report(control.claim(run.id, 'fixture-worker').lease, {
        kind: 'wait', interactionId: id, principal: 'local', input: { kind: 'approval' }, target, continuation: 'after-approval',
        expiresAt: new Date(now + (index === 2 ? -1000 : 60_000)).toISOString(),
      }, undefined, { id: randomUUID(), payload: { route, text: `回复 ${id} 同意` } });
    }
  } finally { seed.close(); }
  const app = await createReadingApp({ filename, lockDigest: 'fixture', now: () => now });
  const server = await serve(app);
  const readInbox = async () => {
    const response = await fetch(`http://127.0.0.1:${portOf(server)}/api/v1/interactions`);
    expect(response.status).toBe(200);
    return (await response.json()).items;
  };
  const record = async (input: NonNullable<ReturnType<typeof feishuCommand>>) => {
    const saved = app.channels.receive('feishu', input);
    app.start();
    await app.idle();
    return app.channels.status().commands.find(row => row.id === saved.id);
  };
  try {
    app.start();
    const reply = event('other', '回复 I1 同意');
    const anotherTenant = { ...reply, tenant_key: 'tenant-B', sender: { ...reply.sender, tenant_key: 'tenant-B' } };
    const anotherUser = { ...reply, sender: { ...reply.sender, sender_id: { open_id: 'open-B' } } };
    for (const unbound of [anotherTenant, anotherUser]) {
      expect(mapFeishuInbound(unbound, binding)).toEqual({ status: 'ignored', reason: 'unbound' });
      expect(feishuCommand(unbound, binding)).toBeUndefined();
    }
    expect(app.channels.status().commands).toEqual([]);
    expect(await record(feishuCommand(anotherTenant, { ...binding, tenantKey: 'tenant-B' })!))
      .toMatchObject({ state: 'rejected', detail: '没有访问此会话运行的权限' });
    expect(await record(feishuCommand(event('ambiguous', '同意'), binding)!))
      .toMatchObject({ state: 'rejected', detail: expect.stringContaining('回复') });
    expect(await readInbox()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'I1', state: 'open' }), expect.objectContaining({ id: 'I2', state: 'open' }),
    ]));
    expect(await record(feishuCommand(event('correct', '回复 I1 同意'), binding)!))
      .toMatchObject({ state: 'handled', runId: runIds[0], detail: '已接收回复' });
    expect(await record(feishuCommand(event('expired', '回复 I3 同意'), binding)!))
      .toMatchObject({ state: 'rejected', detail: 'Interaction is no longer open' });
    expect(await readInbox()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'I1', state: 'answered' }), expect.objectContaining({ id: 'I2', state: 'open' }),
      expect.objectContaining({ id: 'I3', state: 'expired' }),
    ]));
    expect(app.evidence(runIds[0]!).events.filter(item => item.type === 'interaction.answered')).toEqual([
      expect.objectContaining({ origin: 'user', data: expect.objectContaining({ interactionId: 'I1', target: targets[0] }) }),
    ]);
    expect(app.evidence(runIds[1]!).run).toMatchObject({ state: 'waiting_user' });
    for (const unchanged of runIds.slice(1)) {
      expect(app.evidence(unchanged).events.filter(item => item.type === 'interaction.answered')).toHaveLength(0);
    }
    const recorded = new SqliteControlStore(filename);
    try {
      expect(recorded.interaction('I1')?.response).toMatchObject({ value: true, target: targets[0] });
      expect(recorded.interaction('I2')?.response).toBeUndefined();
      expect(recorded.interaction('I3')?.response).toBeUndefined();
    } finally { recorded.close(); }
  } finally {
    await closeHttp(server);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('F05 keeps one listener and resumes the same Run after SDK reconnect and local service restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doself-feishu-recovery-'));
  const sdk = sdkFixture();
  const stop = new AbortController();
  const spool = openChannelSpool(join(dir, 'bridge.sqlite'));
  const listener = feishuListener(binding, sdk, spool, stop.signal);
  const { route } = listener.status();
  const options: Parameters<typeof createReadingApp>[0] = { filename: join(dir, 'main.sqlite'), lockDigest: 'fixture', now: () => Date.parse(instant),
    offers: { officialDomains: { fixture: ['example.com'] }, minimumByUnit: {}, claims: [{
      provider: 'fixture', campaignId: 'sample', round: '1', offerType: 'free-api', title: 'Fixture offer',
      officialUrl: 'https://example.com/offer', verifiedAt: instant, endsAt: '2026-12-03T00:00:00Z', models: ['sample'],
      eligibility: 'public', terms: 'Fixture only', requiresPayment: false,
    }] },
  };
  let app = await createReadingApp(options);
  let server = await serve(app);
  const port = portOf(server);
  const origin = `http://127.0.0.1:${port}`;
  const bridge = localChannelBridge('feishu', origin, bridgeKey);
  const send = vi.fn(async (request: { data: { uuid: string } }) =>
    ({ code: 0, data: { message_id: `fixture-${request.data.uuid}` } }));
  const workers = Promise.all([
    bridge.supervise(listener.status, spool, stop.signal, listener.setAllowed),
    bridge.forwardPending(spool, stop.signal),
    bridge.sendPending(route.account, (id, payload) => sendFeishuDelivery({ id, payload, route, chatId: binding.chatId, create: send }),
      stop.signal, spool),
  ]);
  void workers.catch(() => stop.abort());
  const runtime = () => app.channels.status().runtimes.find(value => value.channel === 'feishu');
  const read = async (path: string) => {
    const response = await fetch(origin + path);
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    expect(sdk.start).not.toHaveBeenCalled();
    app.start();
    await eventually(() => expect(runtime()?.state).toBe('ready'));
    expect(sdk.start).toHaveBeenCalledTimes(1);
    expect(spool.own('another-process', Date.now())).toBe(false);
    await expect(localChannelBridge('feishu', origin, bridgeKey).report(listener.status())).rejects.toMatchObject({ status: 409 });
    sdk.deliver(event('demo', '演示'));
    sdk.deliver(event('offer', '核对活动'));
    await eventually(() => {
      expect(app.interactions()).toEqual([expect.objectContaining({ state: 'open' })]);
      expect(app.briefings.list('offers')).toHaveLength(1);
    });
    const question = app.interactions()[0]!;
    const offer = app.briefings.list('offers')[0] as OfferIssue;
    const key = offer.items[0]!.itemKey;
    await eventually(() => {
      expect(app.evidence(question.runId).run.state).toBe('waiting_user');
      expect(app.channels.status().deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: question.runId, state: 'accepted' }),
        expect.objectContaining({ runId: offer.runId, state: 'accepted' }),
      ]));
    });
    sdk.disconnect();
    await eventually(() => expect(runtime()).toMatchObject({ state: 'degraded', reason: 'platform-disconnected' }));
    expect(sdk.start).toHaveBeenCalledTimes(1);
    await closeHttp(server);
    await app.close();
    sdk.reconnect();
    sdk.deliver(event('reply', `回复 ${question.id} 继续`));
    sdk.deliver(event('correction', `反馈 ${offer.id} ${key} 纠错 补充官方期限`));
    sdk.deliver(event('rating', `反馈 ${offer.id} ${key} 评分 4`));
    expect(spool.counts().pendingIngress).toBe(3);

    app = await createReadingApp(options);
    server = await serve(app, port);
    app.start();
    await eventually(() => {
      expect(app.evidence(question.runId).run.state).toBe('succeeded');
      expect(app.briefings.feedbackFor(offer.id)).toHaveLength(2);
      expect(runtime()?.state).toBe('ready');
    });
    expect(sdk.start).toHaveBeenCalledTimes(1);
    expect(app.evidence(question.runId).events.filter(item => item.type === 'interaction.answered')).toEqual([
      expect.objectContaining({ origin: 'user', data: expect.objectContaining({ interactionId: question.id }) }),
    ]);
    expect(await read(`/api/v1/briefings/${offer.id}/feedback`)).toEqual({ items: expect.arrayContaining([
      expect.objectContaining({ artifactId: offer.id, itemKey: key, kind: 'correction', text: '补充官方期限' }),
      expect.objectContaining({ artifactId: offer.id, itemKey: key, kind: 'rating', score: 4 }),
    ]) });
    expect((await read(`/api/v1/runs/${offer.runId}`)).briefing).toMatchObject({ id: offer.id });
    expect(app.channels.status().commands.filter(command => command.runId === offer.runId)).toHaveLength(3);

    const disable = await fetch(origin + '/api/v1/channels/feishu/settings', { method: 'POST', headers: {
      'Content-Type': 'application/json', Origin: origin,
    }, body: JSON.stringify({ enabled: false }) });
    expect(disable.status).toBe(200);
    expect(await disable.json()).toEqual({ enabled: false });
    await eventually(() => expect(sdk.close).toHaveBeenCalledTimes(1));
    expect(() => sdk.deliver(event('disabled', '演示'))).toThrow('Feishu bridge is disabled');
    expect(spool.counts()).toMatchObject({ pendingIngress: 0, rejectedIngress: 0 });
    expect(runtime()).toMatchObject({ state: 'stopped', enabled: false, reason: 'disabled' });
    expect(app.channels.status().commands).toHaveLength(5);
    expect(sdk.acknowledgements).toHaveLength(5);
  } finally {
    stop.abort();
    listener.setAllowed(false);
    try { await workers; }
    finally {
      await listener.dispose();
      await closeHttp(server);
      await app.close();
      spool.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}, 40_000);

it('F05 closes a pending WebSocket handshake if the local channel is disabled before it completes', async () => {
  const handshake = Promise.withResolvers<void>();
  const socket = sdkFixture();
  const start = socket.start.getMockImplementation()!;
  socket.start.mockImplementation(async receive => { await handshake.promise; await start(receive); });
  const spool = { saveInbound: vi.fn() };
  const listener = feishuListener(binding, socket, spool, new AbortController().signal);
  listener.setAllowed(true);
  listener.setAllowed(false);
  handshake.resolve();
  await listener.dispose();
  expect(socket.state()).toBe('idle');
  expect(() => socket.deliver(event('race', '演示'))).toThrow('Feishu bridge is disabled');
  expect(spool.saveInbound).not.toHaveBeenCalled();
});
