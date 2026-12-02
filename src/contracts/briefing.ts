import { z } from 'zod';
import type { Run } from './control.js';
import { idSchema, utcSchema } from './index.js';
import type { DomainIssue } from './index.js';

export const newsTaskId = 'daily-news';
export const newsEditorTaskId = 'daily-news-editor';
export const offersTaskId = 'model-offers';
export const offerProbeTaskId = 'offer-probe';
export type NewsCitation = { sourceId: string; title: string; url: string; versionRef?: string; evidenceRef?: string;
  normalizedUrl?: string; fingerprint?: string; factKey?: string };
export type NewsItem = {
  itemKey: string; eventKey: string; factKeys: string[]; title: string; originalUrl: string;
  summary: string; citations: NewsCitation[]; exploration: boolean; progress: boolean;
  whySelected?: string; supersededFacts?: string[]; leadFactKey?: string;
};
export type BriefingFeedback = { id: string; artifactId: string; itemKey: string;
  kind: 'useful' | 'duplicate' | 'correction' | 'rating'; text?: string; score?: number; at: string };
export const briefingFeedbackSchema = z.strictObject({ id: idSchema, artifactId: idSchema, itemKey: idSchema,
  kind: z.enum(['useful', 'duplicate', 'correction', 'rating']), text: z.string().trim().min(1).max(1500).optional(),
  score: z.number().int().min(1).max(5).optional(),
}).refine(value => value.kind !== 'correction' || value.text !== undefined, 'Correction needs text')
  .refine(value => (value.kind === 'rating') === (value.score !== undefined), 'Rating needs a score from 1 to 5');

export type NewsDecision = { ref: string; reason: 'no-body' | 'already-published' | 'within-interest' | 'exploration' |
  'recency' | 'quota' | 'merged' | 'feedback-excluded'; eventKey?: string };
export type NewsCollectionSource = { id: string; status: 'updated' | 'empty' | 'not_modified' | 'failed' | 'rate-limited';
  evidenceRef: string; hash?: string; error?: string; httpStatus?: number; retryAt?: number; itemCount: number;
  usableCount: number; duplicates: number; feedbackCount: number };
export type NewsIssue = { kind: 'news'; id: string; runId: string; issueDate: string; createdAt: string; revision: number;
  taskId?: string; items: NewsItem[]; sources: Array<{ id: string; status: string } & Partial<Omit<NewsCollectionSource, 'id' | 'status'>>>;
  explorationShortfall: number; collectionRunId?: string; decisions?: NewsDecision[] };
export type NewsCollection = { sources: NewsCollectionSource[]; configurationHash?: string };
const officialUrl = z.url({ protocol: /^https$/ }).refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash;
});
export const offerClaimSchema = z.strictObject({
  provider: idSchema, campaignId: idSchema, round: idSchema, title: z.string().trim().min(1).max(250),
  officialUrl: officialUrl.optional(), clueUrl: officialUrl.optional(), verifiedAt: utcSchema.optional(),
  startsAt: utcSchema.optional(), endsAt: utcSchema.optional(),
  models: z.array(idSchema).max(40), offerType: z.enum(['tokens', 'credit', 'free-api', 'discount']),
  amount: z.number().finite().positive().optional(), unit: idSchema.optional(),
  eligibility: z.enum(['unknown', 'public', 'new-customer', 'restricted']), terms: z.string().trim().max(1200),
  requiresPayment: z.boolean().optional(), regions: z.array(idSchema).max(30).optional(),
  evidenceQuote: z.string().trim().min(16).max(400).optional(),
}).refine(claim => !claim.startsAt || !claim.endsAt || Date.parse(claim.startsAt) < Date.parse(claim.endsAt), 'Invalid campaign time window');
export const offerSourceSchema = z.strictObject({ id: idSchema, kind: z.enum(['official-json', 'official-page', 'clue-json']),
  url: officialUrl, itemsField: idSchema.default('items'), provider: idSchema.optional(), enabled: z.boolean().default(true),
}).refine(source => source.kind === 'clue-json' || Boolean(source.provider), 'Official sources require a provider');
export type OfferSource = z.infer<typeof offerSourceSchema>;
export const offersConfigSchema = z.strictObject({
  officialDomains: z.record(z.string(), z.array(z.hostname())),
  minimumByUnit: z.record(z.string(), z.number().nonnegative()).default({}),
  claims: z.array(offerClaimSchema).max(150).default([]),
  sources: z.array(offerSourceSchema).max(20).optional(),
  approvedProviders: z.array(idSchema).max(40).optional(), modelIds: z.array(idSchema).max(50).optional(), region: idSchema.optional(),
}).refine(value => !value.sources || new Set(value.sources.map(source => source.id)).size === value.sources.length, 'Offer source IDs must be unique');
export type OffersConfig = z.infer<typeof offersConfigSchema>;
export type OfferClaim = z.infer<typeof offerClaimSchema>;
export type OfferSourceEvidence = { sourceId: string; kind: OfferSource['kind'] | 'configured'; ref: string; checkedAt: string; stale?: boolean };
export type ObservedOffer = { claim: OfferClaim; evidence: OfferSourceEvidence };
export type OfferSourceResult = { id: string; status: 'fetched' | 'empty' | 'denied' | 'failed' | 'rate-limited';
  ref: string; checkedAt: string; claims: number; httpStatus?: number; retryAt?: number; reason?: string };
export type OfferStatus = 'unverified' | 'expired' | 'upcoming' | 'eligibility-unknown' | 'below-threshold' | 'payment-required' |
  'outside-policy' | 'validity-unknown' | 'value-unknown' | 'active';
export type OfferValidation = 'missing-credential' | 'ineligible' | 'quota-unverified' | 'quota-exhausted' | 'rate-or-quota-unknown' |
  'denied' | 'timeout-unknown' | 'invalid-output' | 'inference-confirmed' | 'connection-failed' | 'budget-denied';
export type OfferCostEvidence = { ref: string; amount: number; currency: string };
export type OfferItem = OfferClaim & { itemKey: string; revision: number; status: OfferStatus;
  endpoint: 'untested' | 'reachable' | 'unreachable'; inference: 'untested' | 'succeeded' | 'failed';
  cost: 'unknown' | 'verified-free' | 'charged'; reason?: string; probeRunId?: string; accountAlias?: string; checkedModel?: string;
  checkedAt?: string; validation?: OfferValidation; retryAt?: number; costEvidence?: OfferCostEvidence;
  sourceEvidence?: OfferSourceEvidence; relatedEvidence?: OfferSourceEvidence[]; policyRef?: string; revisionRef?: string;
  probeAvailable?: boolean };
export type OfferIssue = { kind: 'offers'; id: string; runId: string; issueDate: string; createdAt: string; revision: number;
  items: OfferItem[]; sources?: OfferSourceResult[]; policyRef?: string; configurationRef?: string };
export type Briefing = NewsIssue | OfferIssue;
export type BriefingKind = Briefing['kind'];
export const offerProbeSchema = z.strictObject({ artifactId: idSchema, itemKey: idSchema, requestId: idSchema });
export type OfferProbe = z.infer<typeof offerProbeSchema> & { configurationHash: string; offerRevision?: number };
export type OfferProbeResult = Pick<OfferItem, 'endpoint' | 'inference' | 'cost' | 'reason' | 'accountAlias' | 'checkedModel' |
  'validation' | 'retryAt' | 'costEvidence'> & {
  runId: string; checkedAt: string; failureCode?: DomainIssue['code']; quotaRef?: string; requestRef?: string; usageUnits?: number | null;
};

export interface BriefingPort {
  list(kind: BriefingKind): Briefing[];
  start(kind: BriefingKind, key: string): { run: Run; disposition: string };
  feedback(input: z.infer<typeof briefingFeedbackSchema>): BriefingFeedback;
  feedbackFor(id: string): BriefingFeedback[];
  probe(input: z.infer<typeof offerProbeSchema>): { run: Run };
  probeReady(): boolean;
}
