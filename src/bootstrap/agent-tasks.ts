import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { agentCapability, agentReplySchema, agentSettingKey, agentSettingsSchema } from '../contracts/agent-task.js';
import type { AgentCreate } from '../contracts/agent-task.js';
import type { Lease, Run, TaskSpec } from '../contracts/control.js';
import type { BudgetLedger } from '../contracts/execution.js';
import { DomainError, parse } from '../contracts/index.js';
import { inferDirect } from '../adapters/models/direct.js';
import { ModelIdentityMismatch, openAiChat } from '../adapters/models/openai-chat.js';
import type { AgentModelConfig } from '../adapters/models/openai-chat.js';
import { runPolicyTurn } from '../adapters/harness/policy-turn.js';
import type { sqliteAgentRuns } from '../adapters/storage/agent-runs.js';
import type { Control } from '../control/index.js';
import type { contextRevisions } from '../../plugins/context/revisions.js';
import type { ModelProvider, TaskModelPolicy } from '../contracts/models.js';
import type { AgentExecution } from '../contracts/agent-task.js';
import { configurationRef, permittedModel, selectConnection } from './model-routing.js';

export function agentTaskSpec({ title, instruction, harness }: Omit<AgentCreate, 'taskId'>): TaskSpec {
  return { title, kind: 'agent', timezone: 'Asia/Singapore', modelBudget: 1,
    steps: [{ id: 'infer', kind: harness && harness !== 'direct' ? 'harness' : 'model', capability: agentCapability }],
    settings: { [agentSettingKey]: { instruction, ...(harness && { harness }) } } };
}

export function composeAgentTasks(options: {
  control: Control; runs: ReturnType<typeof sqliteAgentRuns>; budget: BudgetLedger; filename: string;
  configs: AgentModelConfig[]; policy: (taskId: string) => TaskModelPolicy; defaultProvider?: ModelProvider;
  context: ReturnType<typeof contextRevisions>;
}) {
  const { control, runs, budget, filename, context } = options;
  const choices = options.configs.map(config => ({ config, connection: config.connection,
    chat: openAiChat(config.connection), configurationHash: configurationRef(config) }));

  function resolveBinding(taskId: string, spec: TaskSpec, frozen?: AgentExecution) {
    const settings = parse(agentSettingsSchema, spec.settings?.[agentSettingKey]);
    const policy = options.policy(taskId);
    const authorized = choices.filter(item => item.config.authorizedTaskIds.includes(taskId));
    const harnessFor = (item: typeof choices[number]) => settings.harness ?? item.config.defaultHarness;
    const ready = (item: typeof choices[number]) => item.chat.configured() &&
      (harnessFor(item) !== 'codex' || Boolean(item.config.codexExecutable));
    const selected = frozen
      ? authorized.find(item => item.configurationHash === frozen.configurationHash && permittedModel(policy, item.connection) &&
        ready(item) && harnessFor(item) === frozen.harness)
      : selectConnection(policy, authorized, options.defaultProvider, ready);
    if (!selected) return undefined;
    const harness = harnessFor(selected);
    return { ...selected, execution: { configurationHash: selected.configurationHash, provider: selected.chat.profile.provider,
      model: selected.chat.profile.model, harness, modelPolicyRevision: policy.revision } };
  }

  function pin(run: Readonly<Run>) {
    const selected = resolveBinding(run.taskId, run.bindings);
    if (!selected) throw new DomainError('DENIED', '请配置该任务所选模型的授权、凭证和运行方式');
    runs.pin(run.id, selected.execution);
  }

  async function execute(run: Run, claimed: Lease) {
    const pinned = runs.get(run.id);
    if (!pinned) throw new DomainError('MISSING_DEP', '缺少该运行的模型授权记录');
    const { execution } = pinned;
    let lease = claimed;
    let heartbeatError: unknown;
    function heartbeat() {
      if (heartbeatError) throw heartbeatError;
      const status = control.heartbeat(lease);
      lease = status.lease;
      return status;
    }
    const timer = setInterval(() => {
      try { heartbeat(); } catch (error) { heartbeatError = error; }
    }, 7000);
    timer.unref();
    try {
      if (!pinned.receipt) {
        const selected = resolveBinding(run.taskId, run.bindings, execution);
        if (!selected) {
          throw new DomainError('DENIED', '任务的模型授权已变化');
        }
        const { config, chat } = selected;
        const { instruction } = parse(agentSettingsSchema, run.bindings.settings?.[agentSettingKey]);
        const scope = { kind: 'task' as const, taskId: run.taskId };
        const assembled = context.assembleForRun({ runId: run.id, taskId: run.taskId, readGlobal: false,
          includeConfigured: config.authorizedConfiguredContextTaskIds?.includes(run.taskId),
          tokenBudget: Math.max(0, config.connection.guaranteedMaxUnits - config.connection.maxOutputTokens - 128),
          countTokens: text => Buffer.byteLength(text), mandatory: ['agent-rules', 'agent-instruction'],
          modules: [{ id: 'agent-rules', revision: 1, source: agentCapability, scope,
            body: 'Follow the user instruction. Return a single JSON object with an answer string. Do not claim actions outside this task.' },
          { id: 'agent-instruction', revision: run.revision, source: `task:${run.taskId}`, scope, body: instruction }] });
        const prompt = assembled.body;
        const initial = heartbeat();
        if (initial.cancelRequested) { control.report(lease, { kind: 'cancelled' }); return; }
        if (initial.pauseRequested) { control.report(lease, { kind: 'checkpoint', checkpoint: 'agent:start' }); return; }
        lease = control.report(lease, { kind: 'event', type: 'context.assembled', data: { ref: assembled.digest,
          selected: assembled.snapshot.selected, omitted: assembled.snapshot.omitted, bytes: assembled.snapshot.tokens },
        }, () => { context.saveAssembly(assembled.record); return {}; }).lease;
        const effectId = `agent-inference-${run.id}`;
        const infer = async () => {
          const before = heartbeat();
          if (before.cancelRequested || before.pauseRequested) throw new DomainError('DENIED', '运行已请求取消或暂停');
          let issued = false;
          let result;
          try {
            result = await inferDirect({ profile: chat.profile, taskId: run.taskId, budgetId: config.connection.budgetId,
              requestId: effectId, materials: [{ taskId: run.taskId, kind: 'agent-instruction', text: prompt }],
              grants: [{ taskId: run.taskId, profileId: chat.profile.id, materialKinds: ['agent-instruction'] }],
              beforeSend() {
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
          const reply = agentReplySchema.safeParse(result.json).data ?? null;
          const requestRef = result.requestId && createHash('sha256').update(result.requestId).digest('hex');
          heartbeat();
          lease = control.report(lease, { kind: 'effect_confirmed', effectId, origin: 'provider', evidenceRef: requestRef }, () => {
            runs.saveReceipt(run.id, { reply });
            return { capabilityId: agentCapability, harness: execution.harness, provider: execution.provider,
              model: execution.model, modelPolicyRevision: execution.modelPolicyRevision ?? 0,
              ...(result.reportedModel && { reportedModel: result.reportedModel }),
              contextRef: assembled.digest, usageTokens: result.units, inputTokens: result.usage?.inputTokens ?? null,
              outputTokens: result.usage?.outputTokens ?? null, cost: null, validReply: Boolean(reply) };
          }).lease;
          return result;
        };
        if (execution.harness === 'direct') await infer();
        else {
          const directory = join(dirname(resolve(filename)), 'agent-sessions', run.id);
          const native = await runPolicyTurn({ harness: execution.harness, directory, prompt, codexExecutable: config.codexExecutable }, infer);
          if (heartbeat().cancelRequested) { control.report(lease, { kind: 'cancelled' }); return; }
          lease = control.report(lease, { kind: 'event', type: 'harness.completed', origin: 'harness', evidenceRef: native.evidenceRef,
            data: { capabilityId: agentCapability, sessionId: native.sessionId, adapter: native.adapter, exitCode: native.exitCode,
              nativeSeq: native.nativeSeq ?? null, eventCount: native.eventCount ?? null },
          }, () => { runs.completeNative(run.id); return {}; }).lease;
        }
      }
      const status = heartbeat();
      if (status.cancelRequested) { control.report(lease, { kind: 'cancelled' }); return; }
      if (status.pauseRequested) { control.report(lease, { kind: 'checkpoint', checkpoint: 'agent:receipt' }); return; }
      const completed = runs.get(run.id);
      if (execution.harness !== 'direct' && !completed?.nativeDone) {
        throw new DomainError('INCOMPATIBLE', '模型已有回执，但 Harness 没有完成记录');
      }
      if (!completed?.receipt?.reply) throw new DomainError('INVALID_INPUT', '模型返回的结果不符合任务格式');
      control.report(lease, { kind: 'succeeded' });
    } catch (error) {
      if (error instanceof DomainError && error.code === 'STALE_LEASE') return;
      const status = heartbeat();
      if (status.cancelRequested) control.report(lease, { kind: 'cancelled' });
      else if (status.pauseRequested && control.run(run.id).modelCalls === 0) {
        control.report(lease, { kind: 'checkpoint', checkpoint: 'agent:start' });
      } else {
        const data = error instanceof ModelIdentityMismatch && { requestedModel: execution.model, reportedModel: error.reportedModel ?? null };
        control.report(lease, { kind: 'failed', code: error instanceof DomainError ? error.code : 'TRANSIENT', retryable: false,
          ...(data && { data }) });
      }
    } finally {
      clearInterval(timer);
    }
  }

  return { resolveExecution: (taskId: string, spec: TaskSpec) => resolveBinding(taskId, spec)?.execution, pin, execute, evidence(run: Run) {
    const pinned = runs.get(run.id);
    if (!pinned) return undefined;
    return { execution: pinned.execution, reply: run.state === 'succeeded' ? pinned.receipt?.reply ?? null : null };
  } };
}
