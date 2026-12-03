import { z } from 'zod';

export const automationSettingKey = 'studioAutomation';
export const automationTaskIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,79}$/);
const field = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/)
  .refine(value => !['constructor', 'prototype'].includes(value));
const scalar = z.union([z.string().max(512), z.number(), z.boolean(), z.null()]);
const row = z.record(field, scalar).refine(value => Object.keys(value).length <= 20);
export const automationItemsSchema = z.array(row).max(96)
  .refine(value => JSON.stringify(value).length <= 7_500, '记录列表超过大小上限');
export const filterItemsCapability = 'json-list.filter@1';
export const projectItemsCapability = 'json-list.project@1';
export const limitItemsCapability = 'json-list.limit@1';
export const automationStepSchema = z.discriminatedUnion('capability', [
  z.strictObject({ capability: z.literal(filterItemsCapability), field, equals: scalar }),
  z.strictObject({ capability: z.literal(projectItemsCapability), fields: z.array(field).min(1).max(20)
    .refine(list => new Set(list).size === list.length) }),
  z.strictObject({ capability: z.literal(limitItemsCapability), count: z.number().int().min(1).max(96) }),
]);
export const automationStepsSchema = z.array(automationStepSchema).min(1).max(12);
export const automationPlanSchema = z.strictObject({ items: automationItemsSchema, steps: automationStepsSchema });
export type AutomationPlan = z.infer<typeof automationPlanSchema>;
export type AutomationItems = AutomationPlan['items'];
export type AutomationStep = AutomationPlan['steps'][number];
export const automationBindingSchema = z.strictObject({
  plan: automationPlanSchema, candidateHash: z.string().regex(/^[a-f0-9]{64}$/),
  environmentRef: z.string().regex(/^[a-f0-9]{64}$/), withdrawn: z.literal(true).optional(),
});
export type AutomationBinding = z.infer<typeof automationBindingSchema>;
