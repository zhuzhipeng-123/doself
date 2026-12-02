import type { ChannelDeliveryPayload, ChannelRoute, ChannelSettlement } from '../../../contracts/channel.js';
import { providerRetryAt } from '../../http/bounded-response.js';
import { feishuMessageRef } from './inbound.js';

type Request = { params: { receive_id_type: 'chat_id' }; data: { receive_id: string; msg_type: 'text'; content: string; uuid: string } };
type ProviderResult = { code?: number; data?: { message_id?: string } };
type ProviderError = { code?: string; response?: { status?: number; headers?: Record<string, unknown> } };

export async function sendFeishuDelivery(options: { id: string; payload: ChannelDeliveryPayload; route: ChannelRoute; chatId: string;
  create(request: Request): Promise<unknown>; now?: () => number }): Promise<ChannelSettlement> {
  const { id, payload, route } = options;
  if (payload.route.channel !== route.channel || payload.route.account !== route.account ||
      payload.route.conversation !== route.conversation || payload.route.principal !== route.principal) {
    return { state: 'failed', reason: 'forbidden' };
  }
  try {
    const response = await options.create({ params: { receive_id_type: 'chat_id' }, data: {
      receive_id: options.chatId, msg_type: 'text', content: JSON.stringify({ text: payload.text }), uuid: id,
    } }) as ProviderResult | null;
    if (response?.code === 0 && typeof response.data?.message_id === 'string' && response.data.message_id) {
      return { state: 'accepted', receipt: feishuMessageRef(route.account, response.data.message_id) };
    }
    if (typeof response?.code === 'number' && response.code !== 0) return { state: 'failed', reason: 'forbidden' };
    return { state: 'unknown', reason: 'transport' };
  } catch (error) {
    const code = (error as ProviderError | null)?.code;
    const response = (error as ProviderError | null)?.response;
    if (response?.status === 429) {
      const now = (options.now ?? Date.now)();
      const retry = providerRetryAt(String(response.headers?.['retry-after'] ?? ''), now) ?? now + 60_000;
      return retry - now <= 86_400_000 ? { state: 'retry', reason: 'rate-limit', retryAfterMs: retry - now }
        : { state: 'failed', reason: 'rate-limit' };
    }
    if (response?.status === 401) return { state: 'failed', reason: 'auth' };
    if (response?.status === 403) return { state: 'failed', reason: 'forbidden' };
    return { state: 'unknown', reason: code === 'ECONNABORTED' || code === 'ETIMEDOUT' ? 'timeout' : 'transport' };
  }
}
