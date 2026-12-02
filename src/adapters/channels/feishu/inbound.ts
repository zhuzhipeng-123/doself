import { createHash } from 'node:crypto';
import { z } from 'zod';
import { idSchema } from '../../../contracts/index.js';
import type { Inbound } from '../../../contracts/control.js';
import { channelInboundSchema } from '../../../contracts/channel.js';

const eventSchema = z.object({
  app_id: idSchema,
  tenant_key: idSchema,
  event_id: idSchema,
  sender: z.object({ sender_type: z.string(), tenant_key: idSchema, sender_id: z.object({ open_id: idSchema }) }),
  message: z.object({ message_id: idSchema, chat_id: idSchema, chat_type: z.string(),
    message_type: z.string(), content: z.string().max(32_000), parent_id: z.string().max(200).optional() }),
});
const textSchema = z.object({ text: z.string().trim().min(1).max(4_000) });

export type FeishuBinding = {
  appId: string;
  tenantKey: string;
  openId: string;
  chatId: string;
  principal: string;
};

function scopedRef(kind: string, ...parts: string[]) {
  return createHash('sha256').update(JSON.stringify([kind, ...parts])).digest('hex');
}

export const feishuMessageRef = (account: string, messageId: string) => scopedRef('feishu-message', account, messageId);

export function feishuRoute(binding: FeishuBinding) {
  const account = scopedRef('feishu-account', binding.appId, binding.tenantKey);
  return { channel: 'feishu' as const, account, conversation: scopedRef('feishu-conversation', account, binding.chatId),
    principal: binding.principal };
}

export function feishuCommand(raw: unknown, binding: FeishuBinding) {
  const value = mapFeishuInbound(raw, binding);
  if (value.status !== 'accepted') return undefined;
  const payload = value.inbound.payload as { text: string; messageRef: string; replyTo?: string };
  return channelInboundSchema.parse({ ...feishuRoute(binding), eventRef: value.inbound.remoteId,
    messageRef: payload.messageRef, text: payload.text, replyTo: payload.replyTo });
}

export function mapFeishuInbound(raw: unknown, binding: FeishuBinding):
  { status: 'accepted'; inbound: Inbound } | { status: 'ignored'; reason: 'malformed' | 'unbound' | 'unsupported' } {
  const parsed = eventSchema.safeParse(raw);
  if (!parsed.success) return { status: 'ignored', reason: 'malformed' };
  const event = parsed.data;
  const { message, sender } = event;
  if (sender.sender_type !== 'user' || message.chat_type !== 'p2p' || message.message_type !== 'text') {
    return { status: 'ignored', reason: 'unsupported' };
  }
  if (event.app_id !== binding.appId || event.tenant_key !== binding.tenantKey ||
      sender.tenant_key !== binding.tenantKey || sender.sender_id.open_id !== binding.openId ||
      message.chat_id !== binding.chatId) return { status: 'ignored', reason: 'unbound' };

  let body: unknown;
  try {
    body = JSON.parse(message.content);
  } catch {
    return { status: 'ignored', reason: 'malformed' };
  }
  const content = textSchema.safeParse(body);
  if (!content.success) return { status: 'ignored', reason: 'malformed' };

  const account = scopedRef('feishu-account', binding.appId, binding.tenantKey);
  const payload: Inbound['payload'] = {
    principal: binding.principal,
    conversation: scopedRef('feishu-conversation', account, message.chat_id),
    messageRef: feishuMessageRef(account, message.message_id),
    text: content.data.text,
  };
  if (message.parent_id) payload.replyTo = feishuMessageRef(account, message.parent_id);
  return { status: 'accepted', inbound: {
    channel: 'feishu', account, remoteId: scopedRef('feishu-event', account, event.event_id), payload,
  } };
}
