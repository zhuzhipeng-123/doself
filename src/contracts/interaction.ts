import { z } from 'zod';
import { idSchema } from './index.js';

const optionSchema = z.strictObject({ id: idSchema, label: z.string().trim().min(1).max(200) });
const options = z.array(optionSchema).min(2).max(32)
  .refine(items => new Set(items.map(item => item.id)).size === items.length, 'Options must have distinct IDs');

export const interactionInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text') }),
  z.strictObject({ kind: z.literal('correction') }),
  z.strictObject({ kind: z.literal('number'), min: z.number(), max: z.number() }),
  z.strictObject({ kind: z.literal('rating') }),
  z.strictObject({ kind: z.literal('single'), options }),
  z.strictObject({ kind: z.literal('multiple'), options }),
  z.strictObject({ kind: z.literal('approval') }),
]).refine(input => input.kind !== 'number' || input.min <= input.max, 'Min must not exceed max');
export type InteractionInput = z.infer<typeof interactionInputSchema>;

export const interactionTargetSchema = z.strictObject({
  artifactId: idSchema,
  itemKey: idSchema.optional(),
  artifactRevision: z.number().int().positive().optional(),
});
