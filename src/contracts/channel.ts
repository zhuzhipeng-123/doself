import { z } from 'zod';
import { idSchema, utcSchema } from './index.js';
import type { Delivery } from './control.js';

const ref = z.string().regex(/^[0-9a-f]{64}$/);
export const channelAccountSchema = ref;
export const channelClaimRefSchema = z.uuid();
export const channelNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
export type ChannelName = z.infer<typeof channelNameSchema>;
export const channelRouteSchema = z.strictObject({ channel: channelNameSchema, account: ref, conversation: ref, principal: idSchema });
export type ChannelRoute = z.infer<typeof channelRouteSchema>;
export const channelInboundSchema = channelRouteSchema.extend({ eventRef: ref, messageRef: ref,
  text: z.string().trim().min(1).max(4000), replyTo: ref.optional() });
export type ChannelInbound = z.infer<typeof channelInboundSchema>;
export type ChannelCommand = { id: string; inbound: ChannelInbound; state: 'pending' | 'handled' | 'rejected';
  receivedAt: string; runId?: string; detail?: string };
export const channelDeliverySchema = z.strictObject({ route: channelRouteSchema, text: z.string().trim().min(1).max(5000),
  deliveryClass: z.enum(['reply', 'proactive']).optional() });
export type ChannelDeliveryPayload = z.infer<typeof channelDeliverySchema>;
const channelFailure = z.enum(['auth', 'forbidden', 'timeout', 'transport', 'unsupported', 'rate-limit', 'missing-context']);
export const channelSettlementSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('accepted'), receipt: ref, clientRef: ref.optional() }),
  z.strictObject({ state: z.enum(['unknown', 'failed']), reason: channelFailure.optional(), clientRef: ref.optional() }),
  z.strictObject({ state: z.literal('retry'), reason: z.literal('rate-limit'), retryAfterMs: z.number().int().min(1000).max(86_400_000) }),
]);
export type ChannelSettlement = z.infer<typeof channelSettlementSchema>;
export const channelSettlementRequestSchema = z.strictObject({ account: channelAccountSchema, claimRef: channelClaimRefSchema,
  result: channelSettlementSchema });
export type ChannelSettlementRequest = z.infer<typeof channelSettlementRequestSchema>;
const runtimeVersion = z.string().regex(/^[0-9a-zA-Z][0-9a-zA-Z.+-]{0,79}$/);
export const channelRuntimeSchema = z.strictObject({ route: channelRouteSchema, sessionRef: z.uuid(),
  state: z.enum(['starting', 'ready', 'degraded', 'auth-required', 'stopped']), runtimeVersion: runtimeVersion.optional(),
  adapterVersion: runtimeVersion.optional(), lastInboundAt: utcSchema.optional(),
  pendingIngress: z.number().int().nonnegative().optional(), rejectedIngress: z.number().int().nonnegative().optional(),
  reason: z.enum(['loopback-unavailable', 'platform-disconnected', 'missing-id', 'spool-unavailable', 'unsupported-runtime', 'disabled']).optional(),
});
export type ChannelRuntime = z.infer<typeof channelRuntimeSchema>;
export const channelIngressRequestSchema = z.strictObject({ sessionRef: z.uuid(), message: channelInboundSchema });
export const channelClaimRequestSchema = z.strictObject({ account: channelAccountSchema, sessionRef: z.uuid() });
export const channelEnabledSchema = z.strictObject({ enabled: z.boolean() });
export const channelDemoTaskId = 'channel-demo';

export interface ChannelPort {
  receive(channel: ChannelName, inbound: ChannelInbound, sessionRef?: string): { id: string; duplicate: boolean };
  claimDelivery(channel: ChannelName, account: string, sessionRef?: string): Delivery | undefined;
  settleDelivery(channel: ChannelName, id: string, request: ChannelSettlementRequest): Delivery;
  reportRuntime(channel: ChannelName, report: ChannelRuntime): { enabled: boolean; leaseUntil?: string };
  setEnabled(channel: ChannelName, enabled: boolean): { enabled: boolean };
  status(): { commands: Array<Omit<ChannelCommand, 'inbound'> & { channel: ChannelName; distinctEvents?: number; replays?: number }>;
    deliveries: Array<Omit<Delivery, 'payload' | 'claimRef' | 'settlementRef'> & { channel: ChannelName; deliveryClass: 'reply' | 'proactive' }>;
    runtimes: Array<Omit<ChannelRuntime, 'route' | 'sessionRef' | 'state'> & {
      channel: ChannelName; enabled: boolean; state: ChannelRuntime['state'] | 'offline'; lastSeenAt?: string;
    }> };
}
