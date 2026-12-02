import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { mapFeishuInbound } from '../../src/adapters/channels/feishu/inbound.js';
import { SqliteControlStore } from '../../src/adapters/storage/control.js';
import { Control } from '../../src/control/index.js';

const binding = { appId: 'app-A', tenantKey: 'tenant-A', openId: 'open-A', chatId: 'chat-A', principal: 'local' };
const event = {
  app_id: binding.appId, tenant_key: binding.tenantKey, event_id: 'event-1',
  sender: { sender_type: 'user', tenant_key: binding.tenantKey, sender_id: { open_id: binding.openId } },
  message: { message_id: 'message-1', chat_id: binding.chatId, chat_type: 'p2p', message_type: 'text',
    content: JSON.stringify({ text: '  同意 I1  ' }), parent_id: 'message-0' },
};

it('F01 maps SDK event and message identities separately and persists repeated event deduplication across restart', () => {
  const original = mapFeishuInbound(event, binding);
  const redelivery = mapFeishuInbound({ ...event, event_id: 'event-2' }, binding);
  if (original.status !== 'accepted' || redelivery.status !== 'accepted') throw new Error('Expected bound events');
  expect(original.inbound.payload).toMatchObject({ principal: 'local', text: '同意 I1',
    replyTo: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(redelivery.inbound.payload).toEqual(original.inbound.payload);
  expect(redelivery.inbound.remoteId).not.toBe(original.inbound.remoteId);
  for (const privateId of [binding.openId, binding.chatId, binding.appId, binding.tenantKey, event.message.message_id]) {
    expect(JSON.stringify(original.inbound)).not.toContain(privateId);
  }

  const dir = mkdtempSync(join(tmpdir(), 'doself-feishu-inbound-'));
  const filename = join(dir, 'control.sqlite');
  const first = new SqliteControlStore(filename);
  try {
    expect(new Control(first).receive(original.inbound)).toEqual({ duplicate: false });
    first.close();
    const reopened = new SqliteControlStore(filename);
    try {
      expect(new Control(reopened).receive(original.inbound)).toEqual({ duplicate: true });
      expect(reopened.db.prepare('SELECT COUNT(*) AS count FROM inbound').get()).toMatchObject({ count: 1 });
    } finally {
      reopened.close();
    }
  } finally {
    first.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('F03 rejects unbound users, apps, tenants, chats, group messages and non-text messages before routing', () => {
  const otherScope = [
    { ...event, app_id: 'app-B' },
    { ...event, tenant_key: 'tenant-B' },
    { ...event, sender: { ...event.sender, tenant_key: 'tenant-B' } },
    { ...event, sender: { ...event.sender, sender_id: { open_id: 'open-B' } } },
    { ...event, message: { ...event.message, chat_id: 'chat-B' } },
  ];
  for (const other of otherScope) expect(mapFeishuInbound(other, binding)).toEqual({ status: 'ignored', reason: 'unbound' });
  for (const other of [
    { ...event, sender: { ...event.sender, sender_type: 'app' } },
    { ...event, message: { ...event.message, chat_type: 'group' } },
    { ...event, message: { ...event.message, message_type: 'image' } },
  ]) expect(mapFeishuInbound(other, binding)).toEqual({ status: 'ignored', reason: 'unsupported' });
  expect(mapFeishuInbound({ ...event, message: { ...event.message, content: 'invalid' } }, binding))
    .toEqual({ status: 'ignored', reason: 'malformed' });
});
