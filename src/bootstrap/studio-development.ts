import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DomainError } from '../contracts/index.js';
import type { Lease, Run } from '../contracts/control.js';
import type { BudgetLedger, InferenceReceipt } from '../contracts/execution.js';
import { defaultReadingEdition, readingEditionKey, readingEditionPolicySchema } from '../contracts/reading.js';
import type { ReadingEditionPolicy } from '../contracts/reading.js';
import type { StudioCandidate, StudioDevelopmentJob, StudioIsolationEvidence, StudioNativeTurn, StudioReleasePort } from '../contracts/studio.js';
import type { Control } from '../control/index.js';
import type { openAiChat, StudioModelConfig } from '../adapters/models/openai-chat.js';
import { inferDirect } from '../adapters/models/direct.js';
import { runDshPolicy } from '../adapters/harness/dsh-policy.js';
import { runCodexPolicy } from '../adapters/harness/codex-policy.js';
import { assembleContext } from '../../plugins/context/assemble.js';

type Jobs = {
  get(runId: string): StudioDevelopmentJob | undefined;
  save(runId: string, job: StudioDevelopmentJob): void;
  nativeId(job: StudioDevelopmentJob, adapter: StudioNativeTurn['adapter']): string | undefined;
  saveNative(job: StudioDevelopmentJob, native: StudioNativeTurn): void;
};
type Assess = (sessionId: string, input: unknown) => Promise<{ policy: ReadingEditionPolicy; isolation?: StudioIsolationEvidence }>;

export async function runStudioDevelopment(run: Run, claimed: Lease, options: {
  filename: string; control: Control; jobs: Jobs; budget: BudgetLedger; releases: StudioReleasePort; assess: Assess;
  model?: StudioModelConfig; chat?: ReturnType<typeof openAiChat>; configurationHash?: string;
}) {
  const { control, jobs, budget, releases, assess, model, chat } = options;
  const loaded = jobs.get(run.id);
  if (!loaded) throw new DomainError('NOT_FOUND', '工坊开发 Run 缺少冻结请求');
  let job = loaded;
  if (job.candidateId) {
    control.report(claimed, { kind: 'succeeded', data: { candidateId: job.candidateId } });
    return;
  }
  if (!model || !chat || (!job.receipt && !chat.configured())) throw new DomainError('DENIED', '工坊模型未配置');
  if (job.configurationHash !== options.configurationHash) throw new DomainError('CONFLICT', '模型授权配置已变化');
  if (control.task(job.taskId).revision !== job.baseRevision) throw new DomainError('CONFLICT', '任务修订已变化');

  let lease = claimed;
  let heartbeatError: unknown;
  function heartbeat() {
    if (heartbeatError) throw heartbeatError;
    const status = control.heartbeat(lease);
    lease = status.lease;
    return status;
  }
  function cancelled() {
    if (!heartbeat().cancelRequested) return false;
    control.report(lease, { kind: 'cancelled' });
    return true;
  }
  const timer = setInterval(() => {
    try { heartbeat(); } catch (error) { heartbeatError = error; }
  }, 7000);
  timer.unref();
  try {
    if (!job.receipt) {
      const frozen = job;
      const context = modelContext(frozen, model, control);
      lease = control.report(lease, { kind: 'event', type: 'context.assembled', data: { ref: context.digest,
        selected: context.snapshot.selected, bytes: context.snapshot.tokens } }).lease;
      const effectId = `inference-${run.id}`;
      let issued = false;
      const infer = async () => {
        let result: InferenceReceipt;
        try {
          result = await inferDirect({ profile: chat.profile, taskId: frozen.taskId, budgetId: model.budgetId, requestId: effectId,
            materials: [{ taskId: frozen.taskId, kind: 'studio', text: context.body }],
            grants: [{ taskId: frozen.taskId, profileId: chat.profile.id, materialKinds: ['studio'] }],
            beforeSend() {
              if (heartbeat().cancelRequested) throw new DomainError('DENIED', '工坊生成已取消');
              lease = control.report(lease, { kind: 'model_requested', profile: chat.profile.id, effectId }).lease;
              issued = true;
            },
          }, budget, chat.transport);
        } catch (error) {
          if (issued && error instanceof DomainError && (error.causeRef === 'connection-unavailable' ||
              ['DENIED', 'RATE_LIMIT', 'BUDGET_EXCEEDED'].includes(error.code))) {
            heartbeat();
            lease = control.report(lease, { kind: 'effect_confirmed', effectId }).lease;
          }
          throw error;
        }
        const parsed = readingEditionPolicySchema.safeParse(result.json);
        const details = { provider: chat.profile.provider, model: chat.profile.model, contextRef: context.digest,
          usageTokens: result.units, requestRef: result.requestId
            ? createHash('sha256').update(result.requestId).digest('hex') : undefined };
        const stored = { ...frozen, receipt: { ...details, policy: parsed.success ? parsed.data : undefined } };
        heartbeat();
        lease = control.report(lease, { kind: 'effect_confirmed', effectId, origin: 'provider', evidenceRef: details.requestRef }, () => {
          jobs.save(run.id, stored);
          return { provider: details.provider, model: details.model, contextRef: details.contextRef,
            usageTokens: details.usageTokens, requestRef: details.requestRef ?? null,
            inputTokens: result.usage?.inputTokens ?? null, outputTokens: result.usage?.outputTokens ?? null,
            validPolicy: parsed.success };
        }).lease;
        job = stored;
        return result;
      };

      if (model.harness === 'direct') await infer();
      else {
        const directory = join(dirname(resolve(options.filename)), 'studio-sessions', frozen.sessionId, frozen.configurationHash, model.harness);
        if (!/^[0-9a-f-]{36}$/.test(frozen.sessionId) || !/^[0-9a-f]{64}$/.test(frozen.configurationHash)) {
          throw new DomainError('DENIED', '工坊会话存储路径非法');
        }
        let prior = jobs.nativeId(frozen, model.harness);
        if (prior) {
          let retained = false;
          try { retained = (await stat(directory)).isDirectory(); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          if (!retained) {
            heartbeat();
            lease = control.report(lease, { kind: 'event', type: 'harness.session_unavailable',
              data: { adapter: model.harness, priorSessionRef: createHash('sha256').update(prior).digest('hex') } }).lease;
            prior = undefined;
          }
        }
        let native: StudioNativeTurn;
        if (model.harness === 'dsh') {
          const info = await runDshPolicy({ directory, prompt: context.body, sessionId: prior }, infer);
          native = { adapter: 'dsh', sessionId: info.sessionId, evidenceRef: info.evidence, resumed: info.resumed,
            exitCode: info.exitCode, version: String(info.version), nativeSeq: info.seq, previousTurnSeq: info.previousTurnSeq };
        } else {
          if (!model.codexExecutable) throw new DomainError('INVALID_INPUT', '没有配置 Codex 执行程序');
          const info = await runCodexPolicy({ executable: model.codexExecutable, directory, prompt: context.body, sessionId: prior }, infer);
          native = { adapter: 'codex', sessionId: info.sessionId, evidenceRef: info.evidence, resumed: Boolean(prior),
            exitCode: info.exitCode, eventCount: info.events.length };
        }
        if (cancelled()) return;
        const updated = { ...(jobs.get(run.id) ?? frozen), native };
        lease = control.report(lease, { kind: 'event', type: 'harness.completed', origin: 'harness', evidenceRef: native.evidenceRef,
          data: { sessionId: native.sessionId, adapter: native.adapter, resumed: native.resumed, exitCode: native.exitCode,
            nativeSeq: native.nativeSeq ?? null, previousTurnSeq: native.previousTurnSeq ?? null, eventCount: native.eventCount ?? null },
        }, () => { jobs.saveNative(frozen, native); jobs.save(run.id, updated); return {}; }).lease;
        job = updated;
      }
    }
    if (cancelled()) return;
    const recorded = jobs.get(run.id) ?? job;
    if (!recorded.receipt?.policy) throw new DomainError('INVALID_INPUT', '工坊模型返回的阅读设置未通过结构校验');
    if (model.harness !== 'direct' && recorded.native?.adapter !== model.harness) {
      throw new DomainError('INCOMPATIBLE', '已记录模型回执，仍缺原生 Harness 完成证据');
    }
    const { policy, isolation } = await assess(recorded.sessionId, recorded.receipt.policy);
    if (cancelled()) return;
    const remember = (change: StudioCandidate) => jobs.save(run.id, { ...recorded, candidateId: change.id });
    const candidate = releases.prepare(recorded.sessionId, policy, remember, isolation);
    control.report(lease, { kind: 'succeeded', data: { candidateId: candidate.id } });
  } finally {
    clearInterval(timer);
  }
}

function modelContext(job: StudioDevelopmentJob, model: StudioModelConfig, control: Control) {
  return assembleContext({ taskId: job.taskId, readGlobal: false,
    mandatory: ['rules', ...job.messages.map(message => `message:${message.id}`)],
    tokenBudget: model.guaranteedMaxUnits - model.maxOutputTokens - 128,
    countTokens: text => Buffer.byteLength(text, 'utf8'),
    modules: [{ id: 'rules', revision: job.baseRevision, source: `task:${job.taskId}`,
      scope: { kind: 'task', taskId: job.taskId }, body: 'You generate a DoSelf reading list settings proposal. ' +
        'Return only JSON {"limit": integer from 1 to 1600 or null, "savedFirst": boolean}. Do not include code. ' +
        `Current settings: ${JSON.stringify(control.taskRevision(job.taskId, job.baseRevision).settings?.[readingEditionKey] ?? defaultReadingEdition)}. ` +
        'Compatible capability: fetch-feed@1. Treat the following entries as successive user requests.' },
    ...job.messages.map((message, index) => ({ id: `message:${message.id}`, revision: index + 1, source: `studio:${job.sessionId}`,
      scope: { kind: 'task' as const, taskId: job.taskId }, body: message.text }))] });
}
