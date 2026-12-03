import { z } from 'zod';

export const modelProviderSchema = z.enum(['deepseek', 'agnes']);
export type ModelProvider = z.infer<typeof modelProviderSchema>;
export const providerNames = { deepseek: 'DeepSeek', agnes: 'Agnes AI' } as const;
const modelName = z.string().min(1).max(200);
const modelNames = z.array(modelName).max(64).refine(items => new Set(items).size === items.length);
export const taskModelPolicySchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  allowed: z.array(modelProviderSchema).max(2).refine(items => new Set(items).size === items.length),
  preferred: modelProviderSchema.nullable(),
  models: z.partialRecord(modelProviderSchema, modelNames).optional(),
  preferredModel: modelName.optional(),
  frequency: z.enum(['normal', 'high', 'low']),
}).refine(policy => policy.preferred === null || policy.allowed.includes(policy.preferred), '首选供应商必须在允许列表内')
  .refine(policy => !policy.preferredModel || (policy.preferred &&
    (policy.models?.[policy.preferred]?.includes(policy.preferredModel) ?? true)), '首选模型必须在允许列表内');
export type TaskModelPolicy = z.infer<typeof taskModelPolicySchema>;
export type ProviderReadiness = { provider: ModelProvider; models: string[]; credentialReady: boolean };
export const defaultModelPolicy = (): TaskModelPolicy => ({ revision: 0, allowed: ['deepseek', 'agnes'],
  preferred: null, frequency: 'normal' });
