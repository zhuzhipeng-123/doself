import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { feishuMessageRef, feishuRoute } from '../../src/adapters/channels/feishu/inbound.js';
import { sendFeishuDelivery } from '../../src/adapters/channels/feishu/send.js';
import { createReadingApp } from '../../src/bootstrap/reading.js';

const route = feishuRoute({ appId: 'fixture-app', tenantKey: 'fixture-tenant', openId: 'fixture-user', chatId: 'fixture-chat', principal: 'local' });
const message = (id: number, text: string, replyTo?: string) => ({ ...route, eventRef: id.toString(16).padStart(64, '0'),
  messageRef: (id + 128).toString(16).padStart(64, '0'), text, replyTo });
const rejection = { state: 'retry' as const, reason: 'rate-limit' as const, retryAfterMs: 5000 };

it('F04 keeps the delivery identity through throttling, fences attempts and records phone confirmation separately', async () => {
  let now = Date.parse('2026-12-01T14:00:00Z');
  const sessionRef = randomUUID();
  const app = await createReadingApp({ filename: ':memory:', lockDigest: 'fixture', now: () => now });
  try {
    app.channels.reportRuntime('feishu', { route, sessionRef, state: 'ready', runtimeVersion: '1.77.0' });
    expect(() => app.channels.reportRuntime('feishu', { route, sessionRef: randomUUID(), state: 'ready' }))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(() => app.channels.receive('feishu', message(1, '演示'), randomUUID())).toThrow(expect.objectContaining({ code: 'DENIED' }));
    const inbound = message(1, '演示');
    const saved = app.channels.receive('feishu', inbound, sessionRef);
    expect(app.channels.receive('feishu', { ...inbound, eventRef: 'a'.repeat(64) }, sessionRef))
      .toMatchObject({ id: saved.id, duplicate: true });
    app.start();
    await app.idle();
    const first = app.channels.claimDelivery('feishu', route.account, sessionRef)!;
    const settle = (id: string, claimRef: string, result: Parameters<typeof app.channels.settleDelivery>[2]['result']) =>
      app.channels.settleDelivery('feishu', id, { account: route.account, claimRef, result });
    expect(settle(first.id, first.claimRef!, rejection)).toMatchObject({ state: 'pending', retryAt: now + 5000 });
    expect(app.channels.claimDelivery('feishu', route.account, sessionRef)).toBeUndefined();
    now += 5000;
    const second = app.channels.claimDelivery('feishu', route.account, sessionRef)!;
    expect(second).toMatchObject({ id: first.id, attempt: 2 });
    expect(second.claimRef).not.toBe(first.claimRef);
    const receipt = { state: 'accepted' as const, receipt: feishuMessageRef(route.account, 'platform-message') };
    expect(() => settle(first.id, first.claimRef!, receipt)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(settle(second.id, second.claimRef!, receipt)).toMatchObject({ state: 'accepted' });
    expect(settle(second.id, second.claimRef!, receipt)).toMatchObject({ state: 'accepted' });
    expect(app.channels.status().deliveries[0]?.visibleConfirmedAt).toBeUndefined();
    app.channels.receive('feishu', message(2, `收到 ${second.id}`), sessionRef);
    app.start();
    await app.idle();
    const events = app.evidence(first.runId).events;
    expect(events.filter(event => event.type === 'delivery.accepted')).toHaveLength(1);
    expect(events.find(event => event.type === 'delivery.visible_confirmed')).toMatchObject({ origin: 'user' });
    expect(app.channels.status().commands.find(row => row.id === saved.id)).toMatchObject({ distinctEvents: 2, replays: 1 });
  } finally { await app.close(); }
});

it('F03/F05 resolves a quoted short reply only within the recorded private conversation', async () => {
  const app = await createReadingApp({ filename: ':memory:', lockDigest: 'fixture' });
  try {
    app.channels.receive('feishu', message(1, '演示'));
    app.start();
    await app.idle();
    const awaiting = app.interactions()[0]!;
    const sent = app.channels.claimDelivery('feishu', route.account)!;
    const receipt = feishuMessageRef(route.account, 'from-platform');
    app.channels.settleDelivery('feishu', sent.id, { account: route.account, claimRef: sent.claimRef!, result: { state: 'accepted', receipt } });
    app.channels.receive('feishu', { ...message(2, '继续', receipt), conversation: 'f'.repeat(64) });
    app.channels.receive('feishu', message(3, '继续'));
    app.start();
    await app.idle();
    expect(app.evidence(awaiting.runId).run.state).toBe('waiting_user');
    app.channels.receive('feishu', message(4, '继续', receipt));
    app.start();
    await app.idle();
    expect(app.evidence(awaiting.runId).run.state).toBe('succeeded');
    const final = app.channels.claimDelivery('feishu', route.account)!;
    expect(final.payload).toMatchObject({ deliveryClass: 'reply', text: expect.stringContaining(awaiting.id) });
    app.channels.settleDelivery('feishu', final.id, { account: route.account, claimRef: final.claimRef!,
      result: { state: 'unknown', reason: 'transport' } });
    expect(app.channels.claimDelivery('feishu', route.account)).toBeUndefined();
  } finally { await app.close(); }
});

it('F04 reports platform outcomes without logging raw identifiers or attempting a second send', async () => {
  let attempts = 0;
  const options = { id: randomUUID(), payload: { route, text: 'fixture' }, route, chatId: 'fixture-chat', now: () => 0 };
  expect(await sendFeishuDelivery({ ...options, async create() {
    attempts++;
    throw { response: { status: 429, headers: { 'retry-after': '5' } } };
  } })).toEqual(rejection);
  expect(attempts).toBe(1);
  expect(await sendFeishuDelivery({ ...options, payload: { ...options.payload, route: { ...route, conversation: 'e'.repeat(64) } },
    async create() { attempts++; } })).toEqual({ state: 'failed', reason: 'forbidden' });
  expect(attempts).toBe(1);
  const result = await sendFeishuDelivery({ ...options, async create(input) {
    expect(input.data.uuid).toBe(options.id);
    return { code: 0, data: { message_id: 'fixture-message' } };
  } });
  expect(result).toMatchObject({ state: 'accepted', receipt: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(JSON.stringify(result)).not.toContain('fixture-message');
});
