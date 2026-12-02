import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { localChannelBridge } from '../../src/adapters/channels/bridge-client.js';
import { openChannelSpool } from '../../src/adapters/channels/spool.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { serveReading } from '../../src/adapters/http/reading/server.js';
import { weixinCommand, weixinRoute } from '../../src/adapters/channels/weixin/inbound.js';
import { weixinSettlement } from '../../src/adapters/channels/weixin/outbound.js';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import { Control } from '../../src/control/index.js';

const binding = { accountId: 'local-test-account', peerId: 'local-test-peer', principal: 'local' };
const route = weixinRoute(binding);
const event = { channel: 'openclaw-weixin', accountId: binding.accountId, conversationId: binding.peerId, senderId: binding.peerId,
  messageId: '18446744073709551615', isGroup: false, content: '演示' };

it('W01/W02 refuses unstable IDs and persists inbound and settlements across a bridge restart', async () => {
  expect(weixinCommand({ ...event, messageId: 'openclaw-weixin:session-generated' }, binding)).toBeUndefined();
  expect(weixinCommand({ ...event, senderId: 'unknown-user' }, binding)).toBeUndefined();
  expect(weixinCommand({ ...event, senderId: undefined, isGroup: true }, binding)).toBeUndefined();
  expect(weixinCommand({ ...event, senderId: undefined, conversationId: 'other-peer' }, binding)).toBeUndefined();
  expect(weixinCommand({ ...event, senderId: undefined, body: 'Decorated message' }, binding)?.text).toBe('演示');
  const inbound = weixinCommand(event, binding)!;
  expect(inbound).toBeDefined();
  expect(JSON.stringify(inbound)).not.toContain(binding.peerId);
  const folder = mkdtempSync(join(tmpdir(), 'doself-weixin-spool-'));
  const file = join(folder, 'spool.sqlite');
  const owner = randomUUID();
  const initial = openChannelSpool(file);
  let closed = false;
  try {
    expect(initial.own(owner, 1000)).toBe(true);
    expect(initial.own(randomUUID(), 1001)).toBe(false);
    initial.saveInbound(inbound);
    initial.saveInbound(inbound);
    initial.saveSettlement('delivery-fixture', { account: route.account, claimRef: randomUUID(), result: { state: 'unknown', reason: 'transport' } });
    initial.close();
    closed = true;
    const restarted = openChannelSpool(file);
    const app = await createReadingApp({ filename: ':memory:', lockDigest: 'fixture' });
    try {
      expect(restarted.inbound()).toEqual([expect.objectContaining({ messageRef: inbound.messageRef })]);
      expect(restarted.settlements()).toHaveLength(1);
      const sessionRef = randomUUID();
      app.channels.setEnabled('weixin', false);
      expect(app.channels.reportRuntime('weixin', { route, sessionRef, state: 'ready' }).enabled).toBe(false);
      expect(() => app.channels.receive('weixin', inbound, sessionRef)).toThrow(expect.objectContaining({ code: 'DENIED' }));
      expect(restarted.counts()).toMatchObject({ pendingIngress: 1 });
      app.channels.setEnabled('weixin', true);
      app.channels.reportRuntime('weixin', { route, sessionRef, state: 'ready' });
      expect(app.channels.receive('weixin', restarted.inbound()[0]!, sessionRef).duplicate).toBe(false);
      expect(app.channels.receive('weixin', restarted.inbound()[0]!, sessionRef).duplicate).toBe(true);
      restarted.finishInbound(inbound.eventRef);
      app.start();
      await app.idle();
      expect(app.interactions()).toHaveLength(1);
      expect(restarted.counts()).toMatchObject({ pendingIngress: 0 });
    } finally { await app.close(); restarted.close(); }
  } finally {
    if (!closed) initial.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

it('W02 replays the durable inbox over loopback after the controller returns and releases the bridge on stop', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'doself-weixin-loopback-'));
  const spool = openChannelSpool(join(folder, 'bridge.sqlite'));
  const app = await createReadingApp({ filename: ':memory:', lockDigest: 'fixture' });
  const key = randomUUID();
  const options = { port: 0, webRoot: resolve('web/reading'), channelKeys: { weixin: key } };
  const close = (server: Awaited<ReturnType<typeof serveReading>>) =>
    new Promise<void>((ready, reject) => server.close(error => error ? reject(error) : ready()));
  const disposable = await serveReading(app, options);
  const address = disposable.address();
  await close(disposable);
  if (!address || typeof address === 'string') throw new Error('Fixture failed to bind');
  const inbound = weixinCommand(event, binding);
  if (!inbound) throw new Error('Fixture failed to build a command');
  const bridge = localChannelBridge('weixin', `http://127.0.0.1:${address.port}`, key);
  const stop = new AbortController();
  let server: Awaited<ReturnType<typeof serveReading>> | undefined;
  const loops = [bridge.supervise(() => ({ route, state: 'ready' }), spool, stop.signal),
    bridge.forwardPending(spool, stop.signal)];
  try {
    spool.saveInbound(inbound);
    await expect(bridge.accept(inbound)).rejects.toThrow();
    expect(spool.counts().pendingIngress).toBe(1);
    expect(app.channels.status().commands).toHaveLength(0);

    server = await serveReading(app, { ...options, port: address.port });
    await vi.waitFor(() => expect(spool.counts().pendingIngress).toBe(0), { timeout: 7000 });
    expect(await bridge.accept(inbound)).toMatchObject({ duplicate: true });
    app.start();
    await app.idle();
    expect(app.interactions().filter(item => item.state === 'open')).toHaveLength(1);
    stop.abort();
    await Promise.all(loops);
    expect(app.channels.status().runtimes[0]?.state).toBe('stopped');
    expect(spool.own(randomUUID(), Date.now())).toBe(true);
  } finally {
    stop.abort();
    await Promise.allSettled(loops);
    if (server) await close(server);
    await app.close();
    spool.close();
    rmSync(folder, { recursive: true, force: true });
  }
}, 12_000);

it('W03 accepts a short-code approval once and only from its bound account and private conversation', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'doself-weixin-approval-'));
  const filename = join(folder, 'control.sqlite');
  const now = () => Date.parse('2026-12-01T09:00:00.000Z');
  const store = new SqliteControlStore(filename);
  const control = new Control(store, { now });
  const approvals = ['QAPPROVAL1', 'QAPPROVAL2'].map((id, index) => {
    const taskId = `approval-fixture-${index}`;
    control.createTask(taskId, { title: taskId, kind: 'automation', timezone: 'Asia/Singapore', modelBudget: 0,
      steps: [{ id: 'review', kind: 'deterministic', capability: 'fixture@1' }] });
    const { run } = control.startRun({ taskId, triggerId: 'fixture', principal: 'local', cause: 'manual', idempotencyKey: id, hop: 0 });
    const target = { artifactId: `artifact-${index}`, itemKey: `item-${index}` };
    control.report(control.claim(run.id, 'fixture').lease, { kind: 'wait', interactionId: id, principal: binding.principal,
      expiresAt: new Date(now() + 60_000).toISOString(), continuation: 'resume', input: { kind: 'approval' }, target },
    undefined, { id: randomUUID(), payload: { route, text: id, deliveryClass: 'reply' } });
    return { id, runId: run.id, target };
  });
  store.close();

  const app = await createReadingApp({ filename, lockDigest: 'fixture', now });
  const respond = (messageId: string, text: string, origin = binding) => {
    const command = weixinCommand({ ...event, messageId, content: text, accountId: origin.accountId,
      conversationId: origin.peerId, senderId: origin.peerId }, origin);
    if (!command) throw new Error('Fixture failed to build a command');
    return app.channels.receive('weixin', command);
  };
  const settle = async () => { app.start(); await app.idle(); };
  try {
    const [first, second] = approvals;
    if (!first || !second) throw new Error('Fixture failed to create both approvals');
    respond('21', `回复 ${first.id} 同意`, { ...binding, accountId: 'other-account' });
    respond('22', `回复 ${first.id} 同意`, { ...binding, peerId: 'other-peer' });
    respond('23', '同意');
    await settle();
    expect(app.interactions().filter(item => item.state === 'open')).toHaveLength(2);
    expect(app.channels.status().commands.filter(command => command.state === 'rejected')).toHaveLength(3);
    expect(respond('24', `回复 ${first.id} 同意`).duplicate).toBe(false);
    expect(respond('24', `回复 ${first.id} 同意`).duplicate).toBe(true);
    await settle();
    expect(app.interactions()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.id, runId: first.runId, target: first.target, state: 'answered' }),
      expect.objectContaining({ id: second.id, runId: second.runId, target: second.target, state: 'open' }),
    ]));
    expect(app.evidence(first.runId).events.filter(entry => entry.type === 'interaction.answered')).toHaveLength(1);
    expect(app.evidence(second.runId).run.state).toBe('waiting_user');
  } finally { await app.close(); rmSync(folder, { recursive: true, force: true }); }
});

it('W04 distinguishes a client ID, a server receipt, known refusal, and a rejected timed retry', () => {
  expect(weixinSettlement({ payload: { messageId: 'generated-by-client' } }, route, 0))
    .toMatchObject({ state: 'unknown', clientRef: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(weixinSettlement({ payload: { messageId: 'generated-by-client', serverMessageId: '9007199254740993' } }, route, 0))
    .toMatchObject({ state: 'accepted', receipt: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(weixinSettlement({ statusCode: 401 }, route, 0)).toMatchObject({ state: 'failed', reason: 'auth' });
  expect(weixinSettlement({ failure: 'missing-context' }, route, 0)).toEqual({ state: 'failed', reason: 'missing-context' });
  expect(weixinSettlement({ failure: 'timeout' }, route, 0)).toMatchObject({ state: 'unknown', reason: 'timeout' });
  expect(weixinSettlement({ statusCode: 429, outcome: 'not_sent', retryAfter: '10' }, route, 0))
    .toEqual({ state: 'retry', reason: 'rate-limit', retryAfterMs: 10_000 });
  expect(weixinSettlement({ statusCode: 429 }, route, 0)).toMatchObject({ state: 'unknown' });
});
