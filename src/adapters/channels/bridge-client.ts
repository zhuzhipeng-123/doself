import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import type { ChannelInbound, ChannelRuntime, ChannelSettlement, ChannelName, ChannelDeliveryPayload } from '../../contracts/channel.js';
import { channelClaimRefSchema, channelDeliverySchema } from '../../contracts/channel.js';
import type { Delivery } from '../../contracts/control.js';
import type { ChannelSpool } from './spool.js';

export class ChannelBridgeHttpError extends Error {
  constructor(readonly status: number) { super(`DoSelf bridge rejected request (${status})`); }
}

async function pause(signal: AbortSignal, milliseconds = 1000) {
  try { await delay(milliseconds, undefined, { signal }); }
  catch (error) { if (!signal.aborted) throw error; }
}

export function localChannelBridge(channel: ChannelName, endpoint: string, key: string) {
  const origin = new URL(endpoint);
  const sessionRef = randomUUID();
  let allowed = false;
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || origin.username || origin.password || key.length < 32) {
    throw new Error('DoSelf bridge requires loopback and a dedicated key');
  }
  async function post<T>(path: string, body: unknown): Promise<T> {
    const result = await fetch(new URL(`/api/v1/channels/${channel}/${path}`, origin), { method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(2500) });
    if (!result.ok) throw new ChannelBridgeHttpError(result.status);
    return result.json() as Promise<T>;
  }
  const accept = (message: ChannelInbound) => post<{ id: string; duplicate: boolean }>('inbound', { sessionRef, message });
  const report = (update: Omit<ChannelRuntime, 'sessionRef'>) => post<{ enabled: boolean }>('runtime', { ...update, sessionRef });
  return {
    accept, report, sessionRef,
    async supervise(status: () => Omit<ChannelRuntime, 'sessionRef'>, spool: ChannelSpool, signal: AbortSignal,
                    onPermission?: (allowed: boolean) => void) {
      try {
        while (!signal.aborted) {
          if (!spool.own(sessionRef, Date.now())) throw new Error('Another local channel bridge owns the spool');
          try {
            const response = await report({ ...status(), ...spool.counts() });
            allowed = response.enabled;
            onPermission?.(allowed);
          } catch (error) {
            allowed = false;
            if (error instanceof ChannelBridgeHttpError && error.status === 403) throw error;
          }
          await pause(signal, 3500);
        }
      } finally {
        allowed = false;
        try { await report({ ...status(), state: 'stopped', ...spool.counts() }); } catch { /* The lease will expire. */ }
        spool.release(sessionRef);
      }
    },
    async forwardPending(spool: ChannelSpool, signal: AbortSignal) {
      while (!signal.aborted) {
        if (!allowed) { await pause(signal); continue; }
        for (const message of spool.inbound()) {
          if (signal.aborted) return;
          try {
            await accept(message);
            spool.finishInbound(message.eventRef);
          } catch (error) {
            if (error instanceof ChannelBridgeHttpError) {
              if (error.status === 403) { allowed = false; break; }
              if ([400, 404, 409].includes(error.status)) {
                spool.finishInbound(message.eventRef, error.status);
                continue;
              }
            }
            break;
          }
        }
        await pause(signal);
      }
    },
    async sendPending(account: string, send: (id: string, payload: ChannelDeliveryPayload) => Promise<ChannelSettlement>,
                      signal: AbortSignal, spool: ChannelSpool) {
      const settle = async (entry: ReturnType<ChannelSpool['saveSettlement']>) => {
        try { await post(`outbox/${entry.deliveryId}/settle`, entry.request); }
        catch (error) {
          if (!(error instanceof ChannelBridgeHttpError && [400, 404, 409].includes(error.status))) throw error;
        }
        spool.finishSettlement(entry.id);
      };
      while (!signal.aborted) {
        try {
          for (const entry of spool.settlements()) await settle(entry);
          if (signal.aborted) return;
          if (!allowed) { await pause(signal); continue; }
          const { item } = await post<{ item: Delivery | null }>('outbox/claim', { sessionRef, account });
          const claim = channelClaimRefSchema.safeParse(item?.claimRef);
          if (item && claim.success && !signal.aborted) {
            const payload = channelDeliverySchema.safeParse(item.payload);
            let settlement: ChannelSettlement;
            try { settlement = payload.success ? await send(item.id, payload.data) : { state: 'failed', reason: 'unsupported' }; }
            catch { settlement = { state: 'unknown', reason: 'transport' }; }
            await settle(spool.saveSettlement(item.id, { account, claimRef: claim.data, result: settlement }));
          }
        } catch (error) {
          if (error instanceof ChannelBridgeHttpError && error.status === 403) allowed = false;
          // Acknowledgement failure leaves the receipt in the spool. The platform send is never repeated here.
        }
        await pause(signal);
      }
    },
  };
}
