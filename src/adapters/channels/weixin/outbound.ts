import { z } from 'zod';
import type { ChannelRoute, ChannelSettlement } from '../../../contracts/channel.js';
import { providerRetryAt } from '../../http/bounded-response.js';
import { stableWeixinMessageId, weixinClientRef, weixinMessageRef } from './inbound.js';

const responseSchema = z.object({ messageId: z.string().max(200).optional(), serverMessageId: z.string().max(200).optional(),
  outcome: z.string().max(100).optional(), statusCode: z.number().int().optional(), retryAfter: z.string().max(100).optional(),
  failure: z.enum(['auth', 'forbidden', 'missing-context', 'timeout']).optional(),
});
const cliSchema = responseSchema.extend({ payload: responseSchema.optional() });

export function weixinSettlement(raw: unknown, route: ChannelRoute, now: number): ChannelSettlement {
  const parsed = cliSchema.safeParse(raw);
  if (!parsed.success) return { state: 'unknown', reason: 'transport' };
  const payload = parsed.data.payload ?? parsed.data;
  const clientRef = payload.messageId ? weixinClientRef(route.account, payload.messageId) : undefined;
  if (payload.statusCode === 401 || payload.failure === 'auth') return { state: 'failed', reason: 'auth', clientRef };
  if (payload.statusCode === 403 || payload.failure === 'forbidden') return { state: 'failed', reason: 'forbidden', clientRef };
  if (payload.failure === 'missing-context') return { state: 'failed', reason: 'missing-context', clientRef };
  if (payload.statusCode === 429 && payload.outcome === 'not_sent') {
    const retry = providerRetryAt(payload.retryAfter, now) ?? now + 60_000;
    return retry - now <= 86_400_000 ? { state: 'retry', reason: 'rate-limit', retryAfterMs: retry - now } : { state: 'failed', reason: 'rate-limit' };
  }
  if (payload.outcome === 'not_sent') return { state: 'failed', reason: 'unsupported', clientRef };
  if (stableWeixinMessageId(payload.serverMessageId)) {
    return { state: 'accepted', receipt: weixinMessageRef(route.account, route.conversation, payload.serverMessageId), clientRef };
  }
  return { state: 'unknown', reason: payload.failure === 'timeout' ? 'timeout' : 'transport', clientRef };
}
