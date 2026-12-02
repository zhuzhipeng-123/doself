import { createHash } from 'node:crypto';
import { offerClaimSchema } from '../../src/contracts/briefing.js';
import type { ObservedOffer, OfferClaim, OfferItem, OfferIssue, OfferSourceEvidence, OfferStatus, OffersConfig } from '../../src/contracts/briefing.js';

export const offerDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const identifier = (claim: OfferClaim) => offerDigest([claim.provider, claim.campaignId, claim.round]);

export function isOfficialUrl(config: OffersConfig, provider: string, url: string) {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname, username, password, search, hash } = new URL(url);
  if (protocol !== 'https:' || username || password || search || hash) return false;
  return Object.hasOwn(config.officialDomains, provider) &&
    config.officialDomains[provider]!.some(domain => domain.toLowerCase() === hostname);
}

function authority(claim: OfferClaim, evidence: OfferSourceEvidence | undefined, config: OffersConfig, now: number) {
  return Boolean(evidence && evidence.kind !== 'clue-json' && claim.officialUrl && claim.verifiedAt &&
    Date.parse(claim.verifiedAt) <= now && isOfficialUrl(config, claim.provider, claim.officialUrl));
}

function status(claim: OfferClaim, proof: OfferSourceEvidence | undefined, config: OffersConfig, now: number, conflict: boolean): OfferStatus {
  if (conflict || !authority(claim, proof, config, now)) return 'unverified';
  if (claim.endsAt && Date.parse(claim.endsAt) <= now) return 'expired';
  if (proof?.stale) return 'unverified';
  if (claim.startsAt && Date.parse(claim.startsAt) > now) return 'upcoming';
  if (claim.requiresPayment) return 'payment-required';
  if ((config.approvedProviders && !config.approvedProviders.includes(claim.provider)) ||
      (config.modelIds && !config.modelIds.some(model => claim.models.includes(model))) ||
      (claim.regions?.length && config.region && !claim.regions.includes(config.region))) return 'outside-policy';
  if (claim.unit && Object.hasOwn(config.minimumByUnit, claim.unit)) {
    if (claim.amount === undefined) return 'value-unknown';
    if (claim.amount < config.minimumByUnit[claim.unit]!) return 'below-threshold';
  }
  if (claim.eligibility !== 'public' || (claim.regions?.length && !config.region)) return 'eligibility-unknown';
  if (!claim.endsAt) return 'validity-unknown';
  return 'active';
}

const claimFields = ['provider', 'campaignId', 'round', 'title', 'officialUrl', 'clueUrl', 'verifiedAt', 'startsAt', 'endsAt',
  'models', 'offerType', 'amount', 'unit', 'eligibility', 'terms', 'requiresPayment', 'regions', 'evidenceQuote'] as const;

function revisionRef(claim: OfferClaim) {
  return offerDigest([claim.provider, claim.campaignId, claim.round, claim.title, claim.officialUrl, claim.startsAt, claim.endsAt,
    claim.models.toSorted(), claim.offerType, claim.amount, claim.unit, claim.eligibility, claim.terms, claim.requiresPayment,
    claim.regions?.toSorted()]);
}

export function offerPolicyRef(config: OffersConfig) {
  return offerDigest([Object.entries(config.minimumByUnit).sort(([a], [b]) => a.localeCompare(b)), config.approvedProviders?.toSorted(),
    config.modelIds?.toSorted(), config.region]);
}

function knownClaims(config: OffersConfig, observations: readonly ObservedOffer[], existing: Map<string, OfferItem>,
                     unavailable: ReadonlySet<string>, checkedAt: string) {
  const sources = (config.sources ?? []).filter(source => source.enabled);
  const indexed = new Map(sources.map(source => [source.id, source]));
  const configured = config.claims.filter(claim => !claim.evidenceQuote || !sources.some(source => source.kind === 'official-page' &&
    source.url === claim.officialUrl && source.provider === claim.provider)).map((claim): ObservedOffer => ({ claim,
    evidence: { sourceId: 'configured', kind: 'configured', ref: revisionRef(claim), checkedAt: claim.verifiedAt ?? checkedAt } }));
  const preserved = [...existing.values()].flatMap((old): ObservedOffer[] => {
    const proof = old.sourceEvidence;
    const current = proof && indexed.get(proof.sourceId);
    if (!proof || !current || current.kind !== proof.kind || !unavailable.has(proof.sourceId)) return [];
    const claim = offerClaimSchema.safeParse(Object.fromEntries(claimFields.map(key => [key, old[key]])));
    return claim.success ? [{ claim: claim.data, evidence: { ...proof, stale: true } }] : [];
  });
  return [...configured, ...observations, ...preserved];
}

export function compileOffers(config: OffersConfig, previous: readonly OfferIssue[], now: number,
                              observed: readonly ObservedOffer[] = [], unavailable: ReadonlySet<string> = new Set()): OfferItem[] {
  const existing = new Map<string, OfferItem>();
  for (const issue of previous) for (const item of issue.items) if (!existing.has(item.itemKey)) existing.set(item.itemKey, item);
  const checkedAt = new Date(now).toISOString();
  const choices = new Map<string, ObservedOffer[]>();
  for (const item of knownClaims(config, observed, existing, unavailable, checkedAt)) {
    const key = identifier(item.claim);
    const prior = choices.get(key) ?? [];
    prior.push(item);
    choices.set(key, prior);
  }
  const policyRef = offerPolicyRef(config);
  const weight = ({ claim, evidence }: ObservedOffer) => authority(claim, evidence, config, now)
    ? evidence.stale ? 2 : evidence.kind === 'configured' ? 3 : 4
    : evidence.kind === 'configured' ? 1 : 0;
  return [...choices].map(([itemKey, candidates]) => {
    const sorted = candidates.toSorted((a, b) => weight(b) - weight(a) || Date.parse(b.evidence.checkedAt) - Date.parse(a.evidence.checkedAt) ||
      a.evidence.sourceId.localeCompare(b.evidence.sourceId));
    const primary = sorted[0]!;
    const clueUrl = primary.claim.clueUrl ?? sorted.find(item => item.claim.clueUrl)?.claim.clueUrl;
    const claim = { ...primary.claim, ...(clueUrl && { clueUrl }) };
    const ref = revisionRef(claim);
    const conflicting = weight(primary) === 4 && sorted.some(item => weight(item) === 4 && revisionRef(item.claim) !== ref);
    const decision = status(claim, primary.evidence, config, now, conflicting);
    const old = existing.get(itemKey);
    const same = old && (old.revisionRef ?? revisionRef(old)) === ref;
    const relatedEvidence = sorted.slice(1, 6).map(item => item.evidence);
    return { ...claim, itemKey, revision: same ? old.revision : (old?.revision ?? 0) + 1,
      revisionRef: ref, policyRef, status: decision, sourceEvidence: primary.evidence, relatedEvidence,
      endpoint: 'untested' as const, inference: 'untested' as const, cost: 'unknown' as const,
      ...(conflicting && { reason: '官方来源的有效条款存在差异，待核实' }) };
  }).sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || a.provider.localeCompare(b.provider) ||
    a.title.localeCompare(b.title));
}
