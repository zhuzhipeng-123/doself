import { randomInt, randomUUID } from 'node:crypto';
import { DomainError } from '../contracts/index.js';
import { offerProbeTaskId, offersTaskId } from '../contracts/briefing.js';
import type { Briefing, OfferIssue, OfferItem, OfferProbe, OfferProbeResult, OffersConfig } from '../contracts/briefing.js';
import type { BudgetLedger } from '../contracts/execution.js';
import type { Lease, Run } from '../contracts/control.js';
import type { Control } from '../control/index.js';
import type { sqliteBriefings } from '../adapters/storage/briefings.js';
import { approvedOfferAccount } from '../adapters/models/offer-account.js';
import { ModelRateLimit, openAiChat } from '../adapters/models/openai-chat.js';
import type { OfferModelConfig } from '../adapters/models/openai-chat.js';
import { inferDirect } from '../adapters/models/direct.js';
import { providerRetryAt } from '../adapters/http/bounded-response.js';
import { collectOfferSource } from '../adapters/http/offer-sources.js';
import { compileOffers, isOfficialUrl, offerDigest, offerPolicyRef } from '../../plugins/offers/catalog.js';
import { localPrincipal } from '../contracts/reading.js';

type Store = ReturnType<typeof sqliteBriefings>;
type Delivery = (run: Run, issue: OfferIssue, selected: ReadonlySet<string>) => Parameters<Control['report']>[3];
type ProbeInput = Omit<OfferProbe, 'configurationHash' | 'offerRevision'>;

export function composeOffers(options: { control: Control; store: Store; config?: OffersConfig; model?: OfferModelConfig;
  budget: BudgetLedger; now: () => number; delivery: Delivery; onError: (error: unknown) => void; permitsProbe?: () => boolean }) {
  const { control, store, now, model, budget, delivery, onError } = options;
  const config: OffersConfig = options.config ?? { officialDomains: {}, minimumByUnit: {}, claims: [] };
  const configurationRef = offerDigest(config);
  const modelRef = model && offerDigest(model);
  const chat = model && openAiChat(model.connection);
  const account = model && approvedOfferAccount(model);
  const official = (provider: string, url: string) => isOfficialUrl(config, provider, url);
  const sources = (config.sources ?? []).filter(source => source.enabled);
  const isWorker = (id: string) => id === offersTaskId || id === offerProbeTaskId;

  function eligible(item: OfferItem) {
    return Boolean(model && item.status === 'active' && item.officialUrl && official(item.provider, item.officialUrl) &&
      item.endsAt && Date.parse(item.endsAt) > now() && (!item.startsAt || Date.parse(item.startsAt) <= now()) &&
      item.provider === model.connection.provider && item.models.includes(model.connection.model) && item.offerType !== 'discount' &&
      (!item.regions?.length || model.accountRegion && item.regions.includes(model.accountRegion)) &&
      (model.paidBudgetAuthorized || item.requiresPayment === false));
  }

  function itemForProbe(input: ProbeInput) {
    const issue = store.get(input.artifactId);
    const item = issue?.kind === 'offers' && issue.items.find(row => row.itemKey === input.itemKey);
    const currentIssue = store.list('offers', 1)[0];
    const current = store.currentOffer(input.itemKey);
    if (!item || !current || current.revision !== item.revision || current.revisionRef !== item.revisionRef ||
        (currentIssue?.kind === 'offers' && currentIssue.configurationRef !== undefined && currentIssue.configurationRef !== configurationRef) ||
        !eligible(current)) throw new DomainError('DENIED', '活动修订、目标模型或账户资格需要重新核实');
    return current;
  }

  function withProbe(issue: Briefing): Briefing {
    if (issue.kind !== 'offers') return issue;
    const live = store.list('offers', 1)[0]?.id === issue.id &&
      (issue.configurationRef === undefined || issue.configurationRef === configurationRef);
    return { ...issue, items: issue.items.map((item): OfferItem => {
      const result = store.lastProbe(issue.id, item.itemKey);
      const status = live && item.status === 'active' && item.endsAt && Date.parse(item.endsAt) <= now() ? 'expired' : item.status;
      const inScope = live && eligible(item);
      const credentialed = Boolean(chat?.configured());
      const paymentGuard = Boolean(model?.paidBudgetAuthorized || model?.quotaEndpoint);
      const probeAvailable = inScope && credentialed && paymentGuard;
      if (result) {
        const { runId, checkedAt, failureCode: _, quotaRef: __, requestRef: ___, usageUnits: ____, ...fields } = result;
        return { ...item, ...fields, status, checkedAt, probeRunId: runId, probeAvailable };
      }
      if (inScope && !credentialed) return { ...item, status, probeAvailable, validation: 'missing-credential', reason: '未注入该账户的凭证' };
      if (inScope && !paymentGuard) return { ...item, status, probeAvailable, validation: 'quota-unverified', reason: '缺少可阻止计费的额度端点' };
      return { ...item, status, probeAvailable };
    }) };
  }

  function request(input: ProbeInput) {
    if (!modelRef) throw new DomainError('DENIED', '活动核验模型未配置');
    const idempotencyKey = offerDigest([input.artifactId, input.itemKey, input.requestId]);
    return control.startRun({ taskId: offerProbeTaskId, triggerId: 'offer-probe', principal: localPrincipal, cause: 'manual',
      idempotencyKey, hop: 0 }, run => {
      if (options.permitsProbe?.() === false) throw new DomainError('DENIED', '活动核验须使用所选供应商的账户配置');
      const item = itemForProbe(input);
      store.createProbe(run.id, { ...input, configurationHash: modelRef, offerRevision: item.revision });
    });
  }

  async function execute(run: Run, initial: Lease) {
    let lease = initial;
    const report = (output: unknown, commit?: Parameters<Control['report']>[2], intent?: Parameters<Control['report']>[3]) => {
      lease = control.report(lease, output, commit, intent).lease;
    };
    function heartbeat() {
      const state = control.heartbeat(lease);
      lease = state.lease;
      return state;
    }

    async function catalog() {
      const wanted = run.bindings.settings?.offerConfigurationRef;
      if (wanted && wanted !== configurationRef) throw new DomainError('CONFLICT', '活动来源配置已修改');
      if (!sources.length && !config.claims.length) {
        report({ kind: 'failed', code: 'MISSING_DEP', retryable: false, data: { modelCalls: 0, missing: 'offer-sources' } });
        return;
      }
      const checkedAt = now();
      const observed = await Promise.all(sources.map(async source => {
        const key = offerDigest(['offer-source', source.id, source.url]);
        const snapshot = await collectOfferSource(source, { checkedAt, retryAt: store.offerBackoff(key), claims: config.claims, official });
        return { key, snapshot };
      }));
      if (heartbeat().cancelRequested) { report({ kind: 'cancelled' }); return; }
      const states = observed.map(value => value.snapshot.state);
      const unavailable = new Set(states.filter(state => ['failed', 'rate-limited', 'denied'].includes(state.status)).map(state => state.id));
      for (const source of states) {
        const { ref, ...data } = source;
        report({ kind: 'event', type: 'offer.source_checked', evidenceRef: ref,
          data: Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)) });
      }
      const previous = store.list('offers', 365).filter((issue): issue is OfferIssue => issue.kind === 'offers');
      const items = compileOffers(config, previous, now(), observed.flatMap(value => value.snapshot.observations), unavailable);
      const historicActive = new Set(previous.flatMap(issue => issue.items.filter(item => item.status === 'active')
        .map(item => offerDigest([item.itemKey, item.revision]))));
      const selected = new Set(items.filter(item => item.status === 'active' && !historicActive.has(offerDigest([item.itemKey, item.revision])))
        .map(item => item.itemKey));
      const issue: OfferIssue = { kind: 'offers', id: randomUUID(), runId: run.id, revision: run.revision,
        issueDate: run.logicalSlot ?? new Intl.DateTimeFormat('sv-SE', { timeZone: run.bindings.timezone, year: 'numeric',
          month: '2-digit', day: '2-digit' }).format(new Date(now())), createdAt: new Date(now()).toISOString(),
        items, sources: states, policyRef: offerPolicyRef(config), configurationRef };
      const persistBackoff = () => {
        for (const { key, snapshot } of observed) if (snapshot.state.retryAt) store.setOfferBackoff(key, snapshot.state.retryAt);
      };
      if (!items.length && states.length && unavailable.size === states.length) {
        report({ kind: 'failed', code: states.every(source => source.status === 'rate-limited') ? 'RATE_LIMIT' : 'TRANSIENT',
          retryable: false, data: { modelCalls: 0, sources: states.length } }, () => { persistBackoff(); return {}; });
        return;
      }
      report({ kind: 'succeeded', data: { modelCalls: 0, offers: items.length, newOrUpdated: selected.size } }, () => {
        persistBackoff();
        store.save(issue);
        return { artifactId: issue.id, policyRef: issue.policyRef ?? null };
      }, selected.size ? delivery(run, issue, selected) : undefined);
    }

    async function probe() {
      const job = store.probe(run.id);
      if (!job || !model || !chat || !account || job.configurationHash !== modelRef ||
          (run.bindings.settings?.execution as { configurationHash?: string } | undefined)?.configurationHash !== modelRef) {
        throw new DomainError('DENIED', '活动核验的账户授权已变化');
      }
      const modelId = model.connection.model;
      const accountAlias = account.accountAlias;
      const record: OfferProbeResult = { runId: run.id, checkedAt: new Date(now()).toISOString(), endpoint: 'untested', inference: 'untested',
        cost: 'unknown', accountAlias, checkedModel: modelId };
      const data = (value: OfferProbeResult) => ({ offerKey: job.itemKey, accountAlias, model: modelId, provider: model.connection.provider,
        endpoint: value.endpoint, inference: value.inference, cost: value.cost, usageUnits: value.usageUnits ?? null,
        validation: value.validation ?? null, requestRef: value.requestRef ?? null, quotaRef: value.quotaRef ?? null,
        retryAt: value.retryAt ? new Date(value.retryAt).toISOString() : null });
      const save = () => {
        store.saveProbe(record);
        if (record.retryAt) store.setOfferBackoff(account.accountKey, record.retryAt);
        return data(record);
      };
      function fail(code: NonNullable<OfferProbeResult['failureCode']>, validation: NonNullable<OfferProbeResult['validation']>, reason: string) {
        Object.assign(record, { failureCode: code, validation, reason });
        report({ kind: 'failed', code, retryable: false }, save);
      }
      const saved = store.probeResult(run.id);
      if (saved && !run.pendingEffect) {
        report(saved.failureCode ? { kind: 'failed', code: saved.failureCode, retryable: false, data: data(saved) }
          : { kind: 'succeeded', data: data(saved) });
        return;
      }
      let item: OfferItem;
      try { item = itemForProbe(job); }
      catch { fail('DENIED', 'ineligible', '活动修订已过期或资格有变化'); return; }
      if (job.offerRevision !== undefined && item.revision !== job.offerRevision) {
        fail('DENIED', 'ineligible', '活动已更新，请核对新修订');
        return;
      }
      if (!chat.configured()) { fail('DENIED', 'missing-credential', '未注入该账户的凭证'); return; }
      const backoff = store.offerBackoff(account.accountKey);
      if (backoff && backoff > now()) {
        record.retryAt = backoff;
        fail('RATE_LIMIT', 'rate-or-quota-unknown', '仍在供应商要求的等待期间');
        return;
      }
      let quotaExpiresAt: number | undefined;
      if (!model.paidBudgetAuthorized) {
        const quota = await account.freeQuota(item, now());
        if (heartbeat().cancelRequested) { report({ kind: 'cancelled' }); return; }
        if (quota.kind !== 'allowed') {
          record.retryAt = quota.retryAt;
          if (quota.kind === 'exhausted') record.quotaRef = quota.ref;
          fail(quota.retryAt ? 'RATE_LIMIT' : 'DENIED', quota.kind === 'exhausted' ? 'quota-exhausted' : 'quota-unverified',
            quota.kind === 'exhausted' ? '账户免费额度低于本次硬上限' : '缺少同账户、同模型、可阻止计费的额度回执');
          return;
        }
        quotaExpiresAt = quota.expiresAt;
        record.quotaRef = quota.ref;
        report({ kind: 'event', type: 'offer.quota_checked', origin: 'provider', evidenceRef: quota.ref,
          data: { offerKey: item.itemKey, accountAlias, model: modelId, expiresAt: new Date(quota.expiresAt).toISOString() } });
      }

      const nonce = randomInt(100_000, 1_000_000);
      const left = randomInt(11, 85);
      const right = randomInt(11, 85);
      const effectId = `offer-${run.id}`;
      let issued = false;
      let inference;
      try {
        inference = await inferDirect({ profile: chat.profile, taskId: offerProbeTaskId, budgetId: model.connection.budgetId,
          requestId: effectId, grants: [], materials: [{ taskId: offerProbeTaskId, kind: 'public',
            text: `Return only JSON {"nonce": ${nonce}, "answer": the numeric sum of ${left} and ${right}}.` }], beforeSend() {
            if (heartbeat().cancelRequested || options.permitsProbe?.() === false) {
              throw new DomainError('DENIED', '活动探针已取消或模型权限已收回');
            }
            itemForProbe(job);
            if (quotaExpiresAt !== undefined && quotaExpiresAt <= now()) throw new DomainError('DENIED', '本次核验的免费额度证明已过期');
            report({ kind: 'model_requested', profile: chat.profile.id, effectId });
            issued = true;
          },
        }, budget, chat.transport);
      } catch (error) {
        const code = error instanceof DomainError ? error.code : 'OUTCOME_UNKNOWN';
        const disconnected = error instanceof DomainError && error.causeRef === 'connection-unavailable';
        const limited = error instanceof ModelRateLimit;
        const invalid = code === 'INVALID_INPUT' || code === 'INCOMPATIBLE';
        const known = disconnected || invalid || ['DENIED', 'RATE_LIMIT', 'BUDGET_EXCEEDED'].includes(code);
        if (issued) {
          record.endpoint = disconnected ? 'unreachable' : known || code === 'TRANSIENT' ? 'reachable' : 'untested';
          record.inference = disconnected ? 'untested' : 'failed';
        }
        if (limited) record.retryAt = providerRetryAt(error.retryAfter, now()) ?? now() + 60_000;
        record.validation = limited ? error.providerCode && model.quotaCodes?.includes(error.providerCode)
          ? 'quota-exhausted' : 'rate-or-quota-unknown' : disconnected ? 'connection-failed' : invalid ? 'invalid-output'
          : code === 'BUDGET_EXCEEDED' ? 'budget-denied' : code === 'DENIED' ? 'denied' : 'timeout-unknown';
        record.reason = error instanceof DomainError ? error.sanitizedMessage : '推理与费用仍待核对';
        record.failureCode = code;
        const cancelled = heartbeat().cancelRequested;
        if (issued && known) report({ kind: 'effect_confirmed', effectId }, save);
        if (cancelled) {
          report({ kind: 'cancelled' });
          return;
        }
        report({ kind: 'failed', code, retryable: false }, save);
        return;
      }

      const answer = inference.json as { nonce?: number; answer?: number } | null;
      const matched = answer?.nonce === nonce && answer.answer === left + right;
      Object.assign(record, { endpoint: 'reachable', inference: matched ? 'succeeded' : 'failed', usageUnits: inference.units,
        requestRef: inference.requestId ? offerDigest(inference.requestId) : undefined,
        validation: matched ? 'inference-confirmed' : 'invalid-output', failureCode: matched ? undefined : 'INVALID_INPUT',
        reason: matched ? '指定模型已完成推理，费用等待同请求的账单证据' : '模型已响应，答案没有通过核验' });
      const received = heartbeat();
      report({ kind: 'effect_confirmed', effectId, origin: 'provider', evidenceRef: record.requestRef }, () => ({
        ...save(), ...(inference.reportedModel && { reportedModel: inference.reportedModel }),
      }));
      if (received.cancelRequested) { report({ kind: 'cancelled' }); return; }
      const cost = await account.billing(inference.requestId, now());
      if (cost) {
        record.cost = cost.amount === 0 ? 'verified-free' : 'charged';
        record.costEvidence = cost;
        record.reason = matched ? '费用已按同账户、同模型、同请求的账单核对' : record.reason;
        const status = heartbeat();
        if (!status.cancelRequested) report({ kind: 'event', type: 'offer.billing_checked', origin: 'provider', evidenceRef: cost.ref,
          data: { amount: cost.amount, currency: cost.currency, cost: record.cost } }, save);
      }
      if (heartbeat().cancelRequested) report({ kind: 'cancelled' });
      else report(matched ? { kind: 'succeeded', data: data(record) } : { kind: 'failed', code: 'INVALID_INPUT', retryable: false, data: data(record) });
    }

    try {
      if (run.taskId === offersTaskId) await catalog();
      else await probe();
    } catch (error) {
      if (error instanceof DomainError && error.code === 'STALE_LEASE') return;
      const state = heartbeat();
      if (state.cancelRequested) report({ kind: 'cancelled' });
      else report({ kind: 'failed', code: error instanceof DomainError ? error.code : 'TRANSIENT', retryable: false });
      onError(error);
    }
  }

  return { configurationRef, modelRef, profileId: chat?.profile.id, isWorker, execute, request, withProbe,
    ready: () => Boolean(options.permitsProbe?.() !== false && chat?.configured() && (model?.paidBudgetAuthorized || model?.quotaEndpoint)) };
}
