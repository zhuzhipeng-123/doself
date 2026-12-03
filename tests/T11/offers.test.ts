import { expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileOffers } from '../../plugins/offers/catalog.js';
import { createReadingApp } from '../../src/bootstrap/reading.js';
import { offerModelSchema } from '../../src/adapters/models/openai-chat.js';
import type { OfferClaim, OfferIssue, OffersConfig } from '../../src/contracts/briefing.js';

const instant = '2026-12-01T01:00:00Z';
const base = Date.parse(instant);
const published: OfferClaim = { provider: 'test-provider', campaignId: 'fixture-campaign', round: 'winter', title: 'Model API credits',
  officialUrl: 'https://provider.example/offer', verifiedAt: '2026-11-28T01:00:00Z', endsAt: '2026-12-02T01:00:00Z',
  models: ['fixture-model'], offerType: 'credit', amount: 25, unit: 'USD', eligibility: 'public', terms: 'Fixture terms', requiresPayment: false };
const config: OffersConfig = { officialDomains: { 'test-provider': ['provider.example'] }, minimumByUnit: { USD: 5 }, claims: [published] };
const empty = async () => ({ status: 'empty' as const, items: [], httpStatus: 200, hash: null, exitCode: 0, error: null });

it('preserves the last offers issue when a restart has no configured sources', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'doself-offer-no-sources-'));
  const options = { filename: join(folder, 'offers.sqlite'), lockDigest: 'fixture', collect: empty, now: () => base };
  let app = await createReadingApp({ ...options, offers: config });
  try {
    const issued = app.briefings.start('offers', 'configured').run;
    await app.idle();
    const previous = app.evidence(issued.id).briefing?.id;
    expect(previous).toBeTruthy();
    await app.close();
    app = await createReadingApp(options);
    const attempt = app.briefings.start('offers', 'missing-source').run;
    await app.idle();
    const failed = app.evidence(attempt.id);
    expect(failed.run).toMatchObject({ state: 'failed', reason: 'MISSING_DEP', modelCalls: 0 });
    expect(failed.briefing).toBeUndefined();
    expect(app.briefings.list('offers').map(issue => issue.id)).toEqual([previous]);
  } finally {
    await app.close();
    await rm(folder, { recursive: true, force: true });
  }
});

it('OFFER-01/02 preserve campaign revisions, time windows, eligibility and unit thresholds', () => {
  const before = compileOffers({ ...config, claims: [published, { ...published, verifiedAt: undefined, clueUrl: 'https://clue.example/a' },
    { ...published, round: 'new-customers', eligibility: 'new-customer' },
    { ...published, round: 'small', amount: 2 }, { ...published, round: 'different-unit', unit: 'credits', amount: 1 },
    { ...published, round: 'unknown-amount', amount: undefined }, { ...published, round: 'unknown-end', endsAt: undefined }] }, [], base);
  expect(before.map(item => [item.round, item.status])).toEqual(expect.arrayContaining([
    ['winter', 'active'], ['new-customers', 'eligibility-unknown'], ['small', 'below-threshold'],
    ['different-unit', 'active'], ['unknown-amount', 'value-unknown'], ['unknown-end', 'validity-unknown'],
  ]));
  expect(before.filter(item => item.round === 'winter')).toHaveLength(1);
  const issue: OfferIssue = { kind: 'offers', id: 'prior', runId: 'r1', issueDate: '2026-12-01', createdAt: instant, revision: 1, items: before };
  const ends = Date.parse(published.endsAt!);
  expect(compileOffers(config, [issue], ends - 60_000)[0]).toMatchObject({ status: 'active', revision: 1 });
  expect(compileOffers(config, [issue], ends + 60_000)[0]).toMatchObject({ status: 'expired', revision: 1 });
  const renewed = { ...published, endsAt: '2026-12-05T01:00:00Z', verifiedAt: instant };
  expect(compileOffers({ ...config, claims: [renewed] }, [issue], ends + 60_000)[0]).toMatchObject({
    itemKey: before.find(item => item.round === 'winter')!.itemKey, status: 'active', revision: 2,
  });
});

it('OFFER-01/04 uses only configured announcement URLs and prevents clues from verifying a campaign', async () => {
  const calls: string[] = [];
  const fake = vi.fn(async (input: string | URL, init?: RequestInit) => {
    calls.push(String(input));
    expect(new Headers(init?.headers).has('Authorization')).toBe(false);
    if (String(input).includes('provider.example')) return Response.json({ items: [{ ...published, verifiedAt: undefined }] });
    return Response.json({ items: [{ ...published, officialUrl: 'https://unexpected.example/claim' },
      { ...published, round: 'rumor', officialUrl: 'https://provider.example/unverified' }] });
  });
  vi.stubGlobal('fetch', fake);
  const app = await createReadingApp({ filename: ':memory:', lockDigest: 'fixture', collect: empty,
    now: () => base, offers: { ...config, claims: [], sources: [
      { id: 'official', kind: 'official-json', provider: 'test-provider', url: 'https://provider.example/catalog', itemsField: 'items', enabled: true },
      { id: 'clues', kind: 'clue-json', url: 'https://clue.example/catalog', itemsField: 'items', enabled: true },
      { id: 'denied', kind: 'official-json', provider: 'test-provider', url: 'https://unexpected.example/catalog', itemsField: 'items', enabled: true },
    ] } });
  try {
    const run = app.briefings.start('offers', 'official').run;
    await app.idle();
    const { events, briefing } = app.evidence(run.id);
    expect(calls.sort()).toEqual(['https://clue.example/catalog', 'https://provider.example/catalog']);
    expect(events).toContainEqual(expect.objectContaining({ type: 'offer.source_checked', data: expect.objectContaining({ status: 'denied' }) }));
    const items = (briefing as OfferIssue).items;
    expect(items).toHaveLength(2);
    expect(items.find(item => item.round === 'winter')).toMatchObject({ status: 'active', sourceEvidence: { kind: 'official-json' } });
    expect(items.find(item => item.round === 'rumor')).toMatchObject({ status: 'unverified', sourceEvidence: { kind: 'clue-json' } });
  } finally { await app.close(); vi.unstubAllGlobals(); }
});

const fixtureAccount = (overrides: { zero?: boolean; quota?: string; billing?: string } = {}) => offerModelSchema.parse({
  authorizedForOfferProbe: true, paidBudgetAuthorized: !overrides.zero, accountAlias: 'local-fixture', quotaEndpoint: overrides.quota,
  billingEndpoint: overrides.billing, quotaCodes: ['fixture_no_quota'], connection: { provider: published.provider, model: 'fixture-model',
    credentialEnv: 'DOSELF_OFFER_FIXTURE_KEY', endpoint: 'https://provider.example/chat', budgetId: 'offer-budget', authorizedTotalUnits: 5000,
    guaranteedMaxUnits: 1100, maxOutputTokens: 128 },
});

const accountResponse = { provider: published.provider, accountAlias: 'local-fixture', model: 'fixture-model',
  evidenceId: 'account-proof', observedAt: instant };
const candidate = 'synthetic-offer-sentinel';
const providerRequest = 'provider-request-fixture';

function microResponse(init: RequestInit | undefined) {
  const request = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
  const values = [...request.messages[0]!.content.matchAll(/\d+/g)].map(value => Number(value[0]));
  return Response.json({ id: providerRequest, model: 'fixture-model', usage: { total_tokens: 20 }, choices: [{ message: {
    content: JSON.stringify({ nonce: values[0], answer: values[1]! + values[2]! }),
  } }] });
}

it('OFFER-03/04 uses a same-account free quota, then applies only a matching per-request bill', async () => {
  let wrongAccount = true;
  let billingMatches = false;
  let issued = 0;
  const fake = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe('https://provider.example');
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${candidate}`);
    if (url.pathname === '/quota') return Response.json({ ...accountResponse,
      accountAlias: wrongAccount ? 'someone-else' : accountResponse.accountAlias, campaignId: published.campaignId, round: published.round,
      expiresAt: '2026-12-01T02:00:00Z', remainingUnits: 5000, billingPolicy: 'reject-billable' });
    if (url.pathname === '/bill') return Response.json({ ...accountResponse,
      requestId: billingMatches ? providerRequest : 'unrelated-request', amount: 0, currency: 'USD' });
    issued++;
    return microResponse(init);
  });
  vi.stubGlobal('fetch', fake);
  vi.stubEnv('DOSELF_OFFER_FIXTURE_KEY', candidate);
  const app = await createReadingApp({ filename: ':memory:', lockDigest: 'fixture', collect: empty, now: () => base, offers: config,
    offerModel: fixtureAccount({ zero: true, quota: 'https://provider.example/quota', billing: 'https://provider.example/bill' }) });
  try {
    const opened = app.briefings.start('offers', 'fixture').run;
    await app.idle();
    const issue = app.evidence(opened.id).briefing as OfferIssue;
    const input = { artifactId: issue.id, itemKey: issue.items[0]!.itemKey, requestId: 'first' };
    const denied = app.briefings.probe(input).run;
    expect(app.briefings.probe(input).run.id).toBe(denied.id);
    await app.idle();
    expect(issued).toBe(0);
    expect((app.briefings.list('offers')[0] as OfferIssue).items[0]).toMatchObject({ validation: 'quota-unverified', cost: 'unknown' });

    wrongAccount = false;
    const actual = app.briefings.probe({ ...input, requestId: 'second' }).run;
    await app.idle();
    expect(issued).toBe(1);
    expect(app.evidence(actual.id).run).toMatchObject({ state: 'succeeded', modelCalls: 1 });
    expect((app.briefings.list('offers')[0] as OfferIssue).items[0]).toMatchObject({ inference: 'succeeded', cost: 'unknown' });

    billingMatches = true;
    const verified = app.briefings.probe({ ...input, requestId: 'third' }).run;
    await app.idle();
    const checked = app.evidence(verified.id);
    const updated = (app.briefings.list('offers')[0] as OfferIssue).items[0];
    expect(updated).toMatchObject({ inference: 'succeeded', cost: 'verified-free', accountAlias: 'local-fixture', checkedModel: 'fixture-model' });
    expect(checked.events).toContainEqual(expect.objectContaining({ type: 'offer.billing_checked', origin: 'provider' }));
    expect(JSON.stringify([updated, checked])).not.toContain(candidate);
    expect(JSON.stringify([updated, checked])).not.toContain(providerRequest);
  } finally { await app.close(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
});

it('OFFER-03/04 keeps missing credentials untested and persists provider backoff without guessing quota', async () => {
  let now = base;
  let specific = false;
  const fake = vi.fn(async () => Response.json({ error: { code: specific ? 'fixture_no_quota' : 'generic_throttle' } },
    { status: 429, headers: { 'Retry-After': '120' } }));
  vi.stubGlobal('fetch', fake);
  vi.stubEnv('DOSELF_OFFER_FIXTURE_KEY', undefined);
  const app = await createReadingApp({ filename: ':memory:', lockDigest: 'fixture', collect: empty, now: () => now, offers: config,
    offerModel: fixtureAccount() });
  try {
    const opened = app.briefings.start('offers', 'fixture').run;
    await app.idle();
    const issue = app.evidence(opened.id).briefing as OfferIssue;
    const input = { artifactId: issue.id, itemKey: issue.items[0]!.itemKey };
    const result = () => (app.briefings.list('offers')[0] as OfferIssue).items[0];
    app.briefings.probe({ ...input, requestId: 'missing' });
    await app.idle();
    expect(result()).toMatchObject({ validation: 'missing-credential', endpoint: 'untested' });
    expect(fake).toHaveBeenCalledTimes(0);
    vi.stubEnv('DOSELF_OFFER_FIXTURE_KEY', candidate);
    app.briefings.probe({ ...input, requestId: 'generic' });
    await app.idle();
    expect(result()).toMatchObject({ validation: 'rate-or-quota-unknown', retryAt: base + 120_000 });
    app.briefings.probe({ ...input, requestId: 'early' });
    await app.idle();
    expect(fake).toHaveBeenCalledTimes(1);
    now += 120_000;
    specific = true;
    app.briefings.probe({ ...input, requestId: 'specific' });
    await app.idle();
    expect(result()).toMatchObject({ validation: 'quota-exhausted', endpoint: 'reachable', cost: 'unknown' });
    expect(fake).toHaveBeenCalledTimes(2);
  } finally { await app.close(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
});
