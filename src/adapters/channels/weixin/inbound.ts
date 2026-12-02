import { createHash } from 'node:crypto';
import { channelInboundSchema } from '../../../contracts/channel.js';

export type WeixinBinding = { accountId: string; peerId: string; principal: string };
const hash = (parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export const stableWeixinMessageId = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);

export function weixinRoute(binding: WeixinBinding) {
  const account = hash(['weixin-account', binding.accountId]);
  return { channel: 'weixin' as const, account, conversation: hash(['weixin-peer', account, binding.peerId]), principal: binding.principal };
}

export const weixinMessageRef = (account: string, conversation: string, id: string) => hash(['weixin-message', account, conversation, id]);
export const weixinClientRef = (account: string, id: string) => hash(['weixin-client', account, id]);

type WeixinMessageScope = { accountId?: string; conversationId?: string; senderId?: string; channel?: string; isGroup?: boolean };

export function matchesWeixinDirect(event: WeixinMessageScope, binding: WeixinBinding) {
  // The pinned Tencent plugin uses the sender as OriginatingTo for a direct message and omits SenderId.
  return event.channel === 'openclaw-weixin' && event.isGroup === false && event.accountId === binding.accountId &&
    event.conversationId === binding.peerId && (event.senderId === undefined || event.senderId === binding.peerId);
}

export function weixinCommand(event: WeixinMessageScope & {
  messageId?: string; replyToId?: string; body?: string; content?: string;
}, binding: WeixinBinding) {
  if (!matchesWeixinDirect(event, binding) || !stableWeixinMessageId(event.messageId)) return undefined;
  const route = weixinRoute(binding);
  const messageRef = weixinMessageRef(route.account, route.conversation, event.messageId);
  const replyTo = stableWeixinMessageId(event.replyToId) ? weixinMessageRef(route.account, route.conversation, event.replyToId) : undefined;
  const checked = channelInboundSchema.safeParse({ ...route, eventRef: messageRef, messageRef, text: event.content ?? event.body, replyTo });
  return checked.success ? checked.data : undefined;
}
