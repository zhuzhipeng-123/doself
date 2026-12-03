import { z } from 'zod';
import { DomainError, idSchema, parse } from '../../contracts/index.js';
import type { ExecutionMaterial, InferenceReceipt, ModelProfile } from '../../contracts/execution.js';
import { dreamScopeSchema } from '../../contracts/dream.js';
import { agentHarnessSchema, agentTaskIdSchema } from '../../contracts/agent-task.js';
import { modelProviderSchema } from '../../contracts/models.js';
import { readBoundedResponse } from '../http/bounded-response.js';

export const officialChatEndpoints = { deepseek: 'https://api.deepseek.com/chat/completions',
  agnes: 'https://apihub.agnes-ai.com/v1/chat/completions' } as const;

const connectionSchema = z.strictObject({
  provider: idSchema, model: idSchema, credentialEnv: z.string().regex(/^[A-Z][A-Z0-9_]+$/),
  endpoint: z.url({ protocol: /^https$/ }).refine(value => {
    const address = new URL(value);
    return !address.username && !address.password && !address.search && !address.hash;
  }),
  budgetId: idSchema, authorizedTotalUnits: z.number().int().positive(),
  guaranteedMaxUnits: z.number().int().positive(),
  maxOutputTokens: z.number().int().min(32).max(2048),
});
export type ModelConnection = z.infer<typeof connectionSchema>;
const adequateBudget = (value: ModelConnection) => value.authorizedTotalUnits >= value.guaranteedMaxUnits &&
  value.guaranteedMaxUnits > value.maxOutputTokens;
export const studioModelSchema = connectionSchema.extend({ authorizedToSendStudioRequests: z.literal(true),
  harness: z.enum(['direct', 'dsh', 'codex']).default('direct'),
  codexExecutable: z.string().min(1).optional(), authorizationEpoch: z.string().min(1).max(100).optional(),
  authorizedConfiguredContextTaskIds: z.array(idSchema).max(100).optional(),
}).refine(value => value.harness !== 'codex' || Boolean(value.codexExecutable), 'Codex needs an explicit executable')
  .refine(adequateBudget, 'Budget must allow request and reply');
export type StudioModelConfig = z.infer<typeof studioModelSchema>;
export const agentModelSchema = z.strictObject({
  connection: connectionSchema.refine(adequateBudget, 'Budget must allow request and reply'),
  authorizedTaskIds: z.array(agentTaskIdSchema).min(1).max(100)
    .refine(ids => ids.length === new Set(ids).size),
  authorizedConfiguredContextTaskIds: z.array(agentTaskIdSchema).max(100).optional(),
  defaultHarness: agentHarnessSchema.default('direct'),
  codexExecutable: z.string().min(1).optional(),
  authorizationEpoch: z.string().min(1).max(100).optional(),
}).refine(value => value.defaultHarness !== 'codex' || Boolean(value.codexExecutable), 'Codex needs an explicit executable')
  .refine(value => value.authorizedConfiguredContextTaskIds?.every(id => value.authorizedTaskIds.includes(id)) ?? true,
    'Context grants require task authorization');
export type AgentModelConfig = z.infer<typeof agentModelSchema>;
export const offerModelSchema = z.strictObject({ connection: connectionSchema.refine(adequateBudget, 'Budget must allow request and reply'),
  authorizedForOfferProbe: z.literal(true), paidBudgetAuthorized: z.boolean(), verifiedFreeQuotaRef: idSchema.optional(),
  accountAlias: idSchema.optional(), accountRegion: idSchema.optional(),
  quotaEndpoint: connectionSchema.shape.endpoint.optional(), billingEndpoint: connectionSchema.shape.endpoint.optional(),
  quotaCodes: z.array(z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/)).max(20).optional(),
}).refine(value => [value.quotaEndpoint, value.billingEndpoint].every(endpoint => !endpoint ||
  new URL(endpoint).origin === new URL(value.connection.endpoint).origin), 'Account endpoints must use the approved model origin');
export type OfferModelConfig = z.infer<typeof offerModelSchema>;
export const dreamModelSchema = z.strictObject({ connection: connectionSchema.refine(adequateBudget, 'Budget must allow request and reply'),
  authorizedMemoryScopes: z.array(dreamScopeSchema).min(1).max(100), authorizationEpoch: z.string().min(1).max(100).optional(),
  authorizedConfiguredContextScopes: z.array(dreamScopeSchema).max(100).optional(),
});
export type DreamModelConfig = z.infer<typeof dreamModelSchema>;

const routedConnectionSchema = connectionSchema.omit({ endpoint: true }).extend({
  provider: modelProviderSchema,
}).refine(value => value.authorizedTotalUnits >= value.guaranteedMaxUnits && value.guaranteedMaxUnits > value.maxOutputTokens);
const routedProfileSchema = z.strictObject({
  connection: routedConnectionSchema,
  authorizedTaskIds: z.array(agentTaskIdSchema).min(1).max(128).refine(items => new Set(items).size === items.length),
  authorizedConfiguredContextTaskIds: z.array(agentTaskIdSchema).max(128).optional(),
  studioHarness: agentHarnessSchema.default('direct'),
  codexExecutable: z.string().min(1).optional(),
  authorizedMemoryScopes: z.array(dreamScopeSchema).max(100).optional(),
  authorizedConfiguredContextScopes: z.array(dreamScopeSchema).max(100).optional(),
}).refine(profile => profile.studioHarness !== 'codex' || Boolean(profile.codexExecutable));
export const modelCatalogSchema = z.strictObject({
  profiles: z.array(routedProfileSchema).min(1).max(64).refine(items =>
    new Set(items.map(({ connection: { provider, model } }) => `${provider}:${model}`)).size === items.length),
  defaultProvider: modelProviderSchema.optional(),
}).refine(value => !value.defaultProvider || value.profiles.some(item => item.connection.provider === value.defaultProvider));
export type ModelCatalogConfig = z.infer<typeof modelCatalogSchema>;

export class ModelRateLimit extends DomainError {
  constructor(readonly retryAfter?: string, readonly providerCode?: string) {
    super('RATE_LIMIT', '模型限流或额度不足');
  }
}

export class ModelIdentityMismatch extends DomainError {
  constructor(readonly reportedModel?: string) {
    super('INCOMPATIBLE', '实际响应模型与配置不一致');
  }
}

export function openAiChat(config: ModelConnection) {
  const tokens = z.number().int().nonnegative();
  const usage = z.object({ total_tokens: tokens, prompt_tokens: tokens.optional(), completion_tokens: tokens.optional() });
  const response = z.object({ id: idSchema.optional(), model: idSchema,
    choices: z.array(z.object({ message: z.object({ content: z.string().trim().min(1).max(10_000) }) })).min(1), usage: usage.optional() });
  const profile: ModelProfile = { id: `${config.provider}:${config.model}`, provider: config.provider,
    model: config.model, credentialRef: config.credentialEnv, guaranteedMaxUnits: config.guaranteedMaxUnits, verified: true, transport: 'direct' };

  function configured() { return Boolean(process.env[profile.credentialRef]); }

  async function transport(selected: ModelProfile, materials: readonly Pick<ExecutionMaterial, 'text'>[]): Promise<InferenceReceipt> {
    const credential = process.env[profile.credentialRef];
    if (!credential || selected.id !== profile.id) throw new DomainError('DENIED', '模型凭证未配置');
    if (!materials.length) throw new DomainError('DENIED', '没有获准提交的材料');
    const text = materials.map(item => item.text).join('\n\n');
    if (Buffer.byteLength(text, 'utf8') + config.maxOutputTokens + 128 > config.guaranteedMaxUnits) {
      throw new DomainError('BUDGET_EXCEEDED', '本次输入超过配置的预算');
    }
    let result: Response;
    try {
      result = await fetch(config.endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: profile.model, max_tokens: config.maxOutputTokens,
          messages: [{ role: 'user', content: text }] }) });
    } catch (failure) {
      const cause = failure instanceof Error ? failure.cause : undefined;
      const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
      if (['ENOTFOUND', 'EHOSTUNREACH', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'].some(value => value === code)) {
        throw new DomainError('TRANSIENT', '无法连接模型端点', false, 'connection-unavailable');
      }
      throw new DomainError('OUTCOME_UNKNOWN', '模型连接中断，费用需要核对');
    }
    if (result.status === 429) {
      let providerCode: string | undefined;
      try {
        const detail = z.object({ error: z.object({ code: z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/) }) })
          .safeParse(JSON.parse(await readBoundedResponse(result, 4096)));
        if (detail.success) providerCode = detail.data.error.code;
      } catch { /* The HTTP status still proves provider throttling. */ }
      throw new ModelRateLimit(result.headers.get('Retry-After')?.slice(0, 100), providerCode);
    }
    if (!result.ok) {
      await result.body?.cancel().catch(() => undefined);
      if (result.status === 401 || result.status === 403) throw new DomainError('DENIED', '模型凭证或权限错误');
      throw new DomainError('TRANSIENT', '模型服务返回错误');
    }
    const reader = result.body?.getReader();
    if (!reader) throw new DomainError('INVALID_INPUT', '模型返回空响应');
    let size = 0;
    const parts: Uint8Array[] = [];
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        size += chunk.value.length;
        if (size > 65_536) throw new DomainError('INVALID_INPUT', '模型响应过大');
        parts.push(chunk.value);
      }
      let decoded: unknown;
      try { decoded = JSON.parse(Buffer.concat(parts).toString('utf8')); }
      catch { throw new DomainError('INVALID_INPUT', '模型返回的响应无法解析'); }
      const envelope = parse(response, decoded);
      const reportedModel = envelope.model === selected.model ? undefined : envelope.model;
      if (reportedModel && !(config.endpoint === officialChatEndpoints.agnes && selected.model === 'agnes-3.0-flash' &&
        reportedModel === 'agnes-3.0-flash-angel')) {
        const safeAgnesId = config.endpoint === officialChatEndpoints.agnes && /^agnes-[a-z0-9.-]{1,64}$/i.test(reportedModel);
        throw new ModelIdentityMismatch(safeAgnesId ? reportedModel : undefined);
      }
      let json: unknown;
      try { json = JSON.parse(envelope.choices[0]!.message.content); }
      catch { json = { invalid: true }; }
      const inputTokens = envelope.usage?.prompt_tokens;
      const outputTokens = envelope.usage?.completion_tokens;
      return { json, units: envelope.usage?.total_tokens ?? null, requestId: envelope.id,
        ...(reportedModel && { reportedModel }),
        usage: inputTokens !== undefined && outputTokens !== undefined ? { inputTokens, outputTokens } : undefined };
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
  return { profile, configured, transport };
}
