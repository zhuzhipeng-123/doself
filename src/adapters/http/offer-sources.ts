import { createHash } from 'node:crypto';
import { offerClaimSchema } from '../../contracts/briefing.js';
import type { ObservedOffer, OfferClaim, OfferSource, OfferSourceResult } from '../../contracts/briefing.js';
import { providerRetryAt, readBoundedResponse } from './bounded-response.js';

type Result = { state: OfferSourceResult; observations: ObservedOffer[] };
type SourcePolicy = { checkedAt: number; retryAt?: number; claims: readonly OfferClaim[]; official(provider: string, address: string): boolean };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const clean = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
const entities: Record<string, string> = { '&amp;': '&', '&nbsp;': ' ', '&quot;': '"', '&lt;': '<', '&gt;': '>', '&#39;': "'" };
function htmlText(raw: string) {
  return clean(raw.replace(/<(style|script|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]*>/g, ' ').replace(/&(?:amp|nbsp|quot|lt|gt|#39);/g, value => entities[value] ?? value));
}

export async function collectOfferSource(source: OfferSource, policy: SourcePolicy): Promise<Result> {
  const checkedAt = new Date(policy.checkedAt).toISOString();
  const sourceRef = sha(JSON.stringify([source.id, source.kind, source.provider, source.url, checkedAt]));
  const without = (status: OfferSourceResult['status'], reason: string, httpStatus?: number, retryAt?: number): Result =>
    ({ state: { id: source.id, status, ref: sourceRef, checkedAt, httpStatus, retryAt, reason, claims: 0 }, observations: [] });
  if (source.kind !== 'clue-json' && (!source.provider || !policy.official(source.provider, source.url))) {
    return without('denied', 'OFFICIAL_HOST_NOT_APPROVED');
  }
  if (policy.retryAt && policy.retryAt > policy.checkedAt) return without('rate-limited', 'BACKOFF', undefined, policy.retryAt);

  try {
    const response = await fetch(source.url, { signal: AbortSignal.timeout(10_000), redirect: 'error',
      headers: { Accept: source.kind === 'official-page' ? 'text/html' : 'application/json' } });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const retry = [429, 503].includes(response.status) ? providerRetryAt(response.headers.get('Retry-After'), policy.checkedAt) : undefined;
      if (retry || response.status === 429) return without('rate-limited', 'SOURCE_RATE_LIMIT', response.status, retry ?? policy.checkedAt + 900_000);
      return without('failed', 'SOURCE_HTTP_ERROR', response.status);
    }
    const raw = await readBoundedResponse(response, 512 * 1024);
    const ref = sha(JSON.stringify([sourceRef, sha(raw)]));
    const proof = { kind: source.kind, sourceId: source.id, ref, checkedAt };
    let claims: OfferClaim[];
    if (source.kind === 'official-page') {
      const content = htmlText(raw);
      const declared = policy.claims.filter(claim => claim.provider === source.provider && claim.officialUrl === source.url && claim.evidenceQuote);
      claims = declared.filter(claim => content.includes(clean(claim.evidenceQuote!))).map(claim => ({ ...claim, verifiedAt: checkedAt }));
      if (claims.length !== declared.length) return without('failed', 'OFFICIAL_QUOTE_NOT_FOUND', response.status);
    } else {
      let data: unknown;
      try { data = JSON.parse(raw); }
      catch { return without('failed', 'INVALID_SOURCE_FORMAT', response.status); }
      const rows = data && typeof data === 'object' && Object.hasOwn(data, source.itemsField)
        ? (data as Record<string, unknown>)[source.itemsField] : undefined;
      if (!Array.isArray(rows) || rows.length > 150) return without('failed', 'INVALID_SOURCE_FORMAT', response.status);
      claims = [];
      for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        const parsed = offerClaimSchema.safeParse({ models: [], eligibility: 'unknown', terms: '', ...row });
        if (!parsed.success || (source.provider && parsed.data.provider !== source.provider)) continue;
        const info = parsed.data;
        if (source.kind === 'clue-json') {
          if (info.officialUrl && !policy.official(info.provider, info.officialUrl)) delete info.officialUrl;
          claims.push({ ...info, verifiedAt: undefined, clueUrl: source.url });
        } else {
          const officialUrl = info.officialUrl ?? source.url;
          if (policy.official(info.provider, officialUrl)) claims.push({ ...info, officialUrl, verifiedAt: checkedAt });
        }
      }
      if (rows.length && !claims.length) return without('failed', 'NO_VALID_SOURCE_RECORDS', response.status);
    }
    return { state: { id: source.id, status: claims.length ? 'fetched' : 'empty', ref, checkedAt,
      claims: claims.length, httpStatus: response.status }, observations: claims.map(claim => ({ claim, evidence: proof })) };
  } catch {
    return without('failed', 'SOURCE_UNAVAILABLE');
  }
}
