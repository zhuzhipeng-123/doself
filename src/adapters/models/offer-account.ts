import { createHash } from 'node:crypto';
import { z } from 'zod';
import { idSchema, utcSchema } from '../../contracts/index.js';
import type { OfferCostEvidence, OfferItem } from '../../contracts/briefing.js';
import { providerRetryAt, readBoundedResponse } from '../http/bounded-response.js';
import type { OfferModelConfig } from './openai-chat.js';

const identity = z.object({ provider: idSchema, model: idSchema, accountAlias: idSchema, evidenceId: idSchema, observedAt: utcSchema });
const quota = identity.extend({ campaignId: idSchema, round: idSchema, expiresAt: utcSchema,
  remainingUnits: z.number().int().nonnegative(), billingPolicy: z.literal('reject-billable') });
const bill = identity.extend({ requestId: idSchema, currency: z.string().regex(/^[A-Z]{3}$/), amount: z.number().finite().nonnegative() });
const ref = (values: unknown) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

type QuotaResult =
  | { kind: 'allowed'; ref: string; expiresAt: number }
  | { kind: 'exhausted'; ref: string; retryAt: number }
  | { kind: 'unknown'; retryAt?: number };

export function approvedOfferAccount(config: OfferModelConfig) {
  const accountAlias = config.accountAlias ?? 'local-account';
  const { connection } = config;
  const origin = new URL(connection.endpoint).origin;
  const accountKey = ref([origin, connection.provider, connection.model, accountAlias]);
  const matches = (value: z.infer<typeof identity>, now: number) => value.accountAlias === accountAlias &&
    value.provider === connection.provider && value.model === connection.model &&
    Date.parse(value.observedAt) >= now - 300_000 && Date.parse(value.observedAt) <= now + 60_000;

  async function get(path: string | undefined, params: Record<string, string>, now: number): Promise<{ payload?: unknown; retryAt?: number }> {
    const credential = process.env[connection.credentialEnv];
    if (!path || !credential) return {};
    const target = new URL(path);
    if (target.origin !== origin || target.protocol !== 'https:' || target.username || target.password || target.search || target.hash) return {};
    for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
    try {
      const response = await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(7000),
        headers: { Accept: 'application/json', Authorization: `Bearer ${credential}` } });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { retryAt: response.status === 429 ? providerRetryAt(response.headers.get('Retry-After'), now) ?? now + 60_000 : undefined };
      }
      return { payload: JSON.parse(await readBoundedResponse(response, 16_384)) as unknown };
    } catch { return {}; }
  }

  async function freeQuota(item: OfferItem, now: number): Promise<QuotaResult> {
    const result = await get(config.quotaEndpoint, { model: connection.model, campaign: item.campaignId, round: item.round }, now);
    const parsed = quota.safeParse(result.payload);
    if (!parsed.success || !matches(parsed.data, now) || parsed.data.campaignId !== item.campaignId || parsed.data.round !== item.round ||
        Date.parse(parsed.data.expiresAt) <= now) return { kind: 'unknown', retryAt: result.retryAt };
    const evidence = ref([accountKey, item.itemKey, parsed.data.evidenceId, parsed.data.observedAt]);
    const expiresAt = Date.parse(parsed.data.expiresAt);
    if (parsed.data.remainingUnits < connection.guaranteedMaxUnits) return { kind: 'exhausted', ref: evidence, retryAt: expiresAt };
    return { kind: 'allowed', ref: evidence, expiresAt };
  }

  async function billing(requestId: string | undefined, now: number): Promise<OfferCostEvidence | undefined> {
    if (!requestId) return undefined;
    const result = await get(config.billingEndpoint, { request_id: requestId }, now);
    const parsed = bill.safeParse(result.payload);
    if (!parsed.success || !matches(parsed.data, now) || parsed.data.requestId !== requestId) return undefined;
    return { ref: ref([accountKey, parsed.data.evidenceId, requestId]), amount: parsed.data.amount, currency: parsed.data.currency };
  }

  return { accountAlias, accountKey, billing, freeQuota };
}
