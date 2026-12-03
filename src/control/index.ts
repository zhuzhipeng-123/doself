import { createHash, randomUUID } from 'node:crypto';
import { DomainError, eventSchema, idSchema, parse } from '../contracts/index.js';
import type { RunEvent } from '../contracts/index.js';
import { commandSchema, inboundSchema, leaseSchema, replySchema, reportSchema, startSchema, taskSpecSchema } from '../contracts/control.js';
import type { ControlStore, Delivery, Interaction, Lease, Reply, Run, Task } from '../contracts/control.js';
import type { ChannelSettlement } from '../contracts/channel.js';
import { isDeepStrictEqual } from 'node:util';
import { localTaskBinding } from '../contracts/tasks.js';
import { validateReply } from './interaction/input.js';

type EventData = RunEvent['data'];
type RunReply = { runId: string; state: Run['state']; duplicate: boolean };
const terminal = new Set<Run['state']>(['succeeded', 'failed', 'cancelled']);

function canonical(value: Reply['value']): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key]!)}`).join(',')}}`;
}

export class Control {
  private readonly now: () => number;
  private readonly leaseMs: number;

  constructor(private readonly store: ControlStore, options: { now?: () => number; leaseMs?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.leaseMs = options.leaseMs ?? 30_000;
  }

  createTask(id: string, input: unknown, record?: (task: Readonly<Task>) => void): Task {
    parse(idSchema, id);
    const spec = this.checkedSpec(input);
    return this.store.transaction(() => {
      if (this.store.task(id)) throw new DomainError('CONFLICT', 'Task already exists');
      const task = { id, revision: 1, enabled: true };
      this.store.saveTask(task);
      this.store.saveRevision(id, task.revision, spec);
      record?.(task);
      return task;
    });
  }

  changeTask(id: string, expectedRevision: number, input: unknown, record?: (task: Readonly<Task>) => void,
             options?: { enabled: boolean }) {
    const spec = this.checkedSpec(input);
    return this.store.transaction(() => {
      const task = this.task(id);
      if (expectedRevision !== task.revision) throw new DomainError('CONFLICT', 'Task revision changed');
      task.revision++;
      if (options) task.enabled = options.enabled;
      this.store.saveRevision(id, task.revision, spec);
      this.store.saveTask(task);
      record?.(task);
      return task;
    });
  }

  registerLocalTasks(entries: readonly { id: string; spec: unknown }[]) {
    const checked = entries.map(({ id, spec }) => ({ id: parse(idSchema, id), spec: this.checkedSpec(spec) }));
    if (new Set(checked.map(entry => entry.id)).size !== checked.length) {
      throw new DomainError('CONFLICT', '本机任务标识重复');
    }
    this.store.transaction(() => {
      for (const { id, spec } of checked) {
        const binding = localTaskBinding(spec);
        if (!binding) throw new DomainError('INVALID_INPUT', '本机任务缺少模块绑定');
        const current = this.store.task(id);
        if (current) {
          const previous = this.taskRevision(id, current.revision);
          if (localTaskBinding(previous)?.pluginId !== binding.pluginId) {
            throw new DomainError('CONFLICT', `任务标识已占用: ${id}`);
          }
          if (isDeepStrictEqual(previous, spec)) continue;
        }
        const task = { id, revision: (current?.revision ?? 0) + 1, enabled: current?.enabled ?? true };
        if (!current) this.store.saveTask(task);
        this.store.saveRevision(id, task.revision, spec);
        if (current) this.store.saveTask(task);
      }
    });
  }

  setEnabled(id: string, enabled: boolean) {
    this.store.transaction(() => this.store.saveTask({ ...this.task(id), enabled }));
  }

  task(id: string): Task {
    const task = this.store.task(id);
    if (!task) throw new DomainError('NOT_FOUND', 'Task not found');
    return task;
  }

  taskRevision(id: string, revision: number) {
    const spec = this.store.revision(id, revision);
    if (!spec) throw new DomainError('NOT_FOUND', 'Task revision not found');
    return spec;
  }

  private checkedSpec(input: unknown) {
    const spec = parse(taskSpecSchema, input);
    try {
      new Intl.DateTimeFormat('en', { timeZone: spec.timezone });
    } catch {
      throw new DomainError('INVALID_INPUT', 'Invalid task timezone');
    }
    if (new Set(spec.steps.map(step => step.id)).size !== spec.steps.length) {
      throw new DomainError('INVALID_INPUT', 'Task step IDs must be unique');
    }
    return spec;
  }

  startRun(input: unknown, commit?: (run: Readonly<Run>) => void,
           options?: { defaultTimeoutMs: number }): { run: Run; disposition: 'accepted' | 'duplicate' | 'queued' } {
    const request = parse(startSchema, input);
    const key = JSON.stringify(['start', request.principal, request.triggerId, request.idempotencyKey]);
    const fingerprint = JSON.stringify(request);
    return this.store.transaction(() => {
      const prior = this.replay<string>(key, fingerprint);
      if (prior) return { run: this.run(prior), disposition: 'duplicate' };
      const task = this.task(request.taskId);
      if (!task.enabled) throw new DomainError('DENIED', 'Task is disabled');
      if (request.logicalSlot) {
        const slotRun = this.store.runForSlot(task.id, request.logicalSlot);
        if (slotRun) {
          this.remember(key, fingerprint, slotRun.id);
          return { run: slotRun, disposition: 'duplicate' };
        }
      }
      if (request.deadline && Date.parse(request.deadline) <= this.now()) {
        throw new DomainError('TIMEOUT', 'Deadline already elapsed');
      }
      if (request.parentRunId && this.run(request.parentRunId).hop + 1 !== request.hop) {
        throw new DomainError('INVALID_INPUT', 'Invalid trigger chain');
      }
      if (!request.parentRunId && request.hop !== 0) throw new DomainError('INVALID_INPUT', 'Missing parent run');
      const bindings = this.store.revision(task.id, task.revision);
      if (!bindings) throw new DomainError('INCOMPATIBLE', 'Missing task revision');
      const deadline = request.deadline ?? (options && this.iso(this.now() + options.defaultTimeoutMs));
      const run: Run = {
        id: randomUUID(), taskId: task.id, principal: request.principal, revision: task.revision, state: 'queued', stateVersion: 0,
        bindings, logicalSlot: request.logicalSlot, deadline, createdAt: this.iso(),
        attempt: 0, leaseEpoch: 0, modelCalls: 0, parentRunId: request.parentRunId, hop: request.hop,
      };
      this.transition(run, 'run.queued', { cause: request.cause, triggerId: request.triggerId });
      commit?.(run);
      this.remember(key, fingerprint, run.id);
      return { run, disposition: this.store.hasRunning(task.id) ? 'queued' : 'accepted' };
    });
  }

  claim(id: string, worker: string) {
    const workerId = parse(idSchema, worker);
    return this.store.transaction(() => {
      const run = this.run(id);
      if (run.state !== 'queued' || (run.retryAt ?? 0) > this.now() || this.store.hasRunning(run.taskId)) {
        throw new DomainError('CONFLICT', 'Run cannot be claimed now');
      }
      if (this.overdue(run)) throw new DomainError('TIMEOUT', 'Run deadline elapsed');
      run.state = 'running';
      run.workerId = workerId;
      run.attempt++;
      run.leaseEpoch++;
      run.leaseUntil = this.now() + this.leaseMs;
      delete run.retryAt;
      this.transition(run, 'run.claimed', { workerId, leaseEpoch: run.leaseEpoch });
      return { run, lease: this.lease(run, workerId) };
    });
  }

  heartbeat(input: unknown) {
    const lease = parse(leaseSchema, input);
    return this.store.transaction(() => {
      const run = this.leased(lease, true, true);
      run.leaseUntil = this.now() + this.leaseMs;
      this.store.saveRun(run);
      return { lease: this.lease(run, lease.workerId), cancelRequested: Boolean(run.cancelRequested),
        pauseRequested: Boolean(run.pauseRequested) };
    });
  }

  report(input: unknown, output: unknown, commit?: (run: Readonly<Run>) => EventData,
         delivery?: { id: string; payload: Reply['value'] }) {
    const lease = parse(leaseSchema, input);
    const report = parse(reportSchema, output);
    return this.store.transaction(() => {
      const run = this.leased(lease, report.kind === 'cancelled' || report.kind === 'effect_confirmed');
      let type: string = `run.${report.kind}`;
      let data: EventData = {};
      switch (report.kind) {
        case 'event':
          if (report.type.startsWith('run.')) throw new DomainError('DENIED', 'Reserved event type');
          type = report.type;
          data = { ...report.data, ...commit?.(run) };
          break;
        case 'checkpoint':
          if (run.pendingEffect) throw new DomainError('OUTCOME_UNKNOWN', 'Effect must be confirmed first');
          run.checkpoint = report.checkpoint;
          if (run.pauseRequested) {
            delete run.pauseRequested;
            this.leave(run, 'paused');
            type = 'run.paused';
          }
          data = { checkpoint: report.checkpoint };
          break;
        case 'effect_pending':
          if (run.pendingEffect) throw new DomainError('CONFLICT', 'An external effect is already pending');
          run.pendingEffect = report.effectId;
          data = { effectId: report.effectId };
          break;
        case 'effect_confirmed':
          if (run.pendingEffect !== report.effectId) throw new DomainError('CONFLICT', 'External effect mismatch');
          delete run.pendingEffect;
          data = { ...commit?.(run), effectId: report.effectId };
          break;
        case 'model_requested':
          if (run.modelCalls >= run.bindings.modelBudget) throw new DomainError('BUDGET_EXCEEDED', 'Run model call limit reached');
          if (report.effectId) {
            if (run.pendingEffect) throw new DomainError('CONFLICT', 'An external effect is already pending');
            run.pendingEffect = report.effectId;
          }
          run.modelCalls++;
          data = { profile: report.profile, ...(report.effectId && { effectId: report.effectId }) };
          break;
        case 'wait': {
          if (run.pendingEffect) throw new DomainError('OUTCOME_UNKNOWN', 'Effect must be confirmed first');
          if (Date.parse(report.expiresAt) <= this.now()) throw new DomainError('INVALID_INPUT', 'Interaction has expired');
          if (this.store.interaction(report.interactionId)) throw new DomainError('CONFLICT', 'Interaction already exists');
          if (report.choices && report.input) throw new DomainError('INVALID_INPUT', 'Declare choices or a typed input');
          const interaction: Interaction = {
            id: report.interactionId, runId: run.id, principal: report.principal, expiresAt: report.expiresAt,
            continuation: report.continuation, choices: report.choices, state: 'open',
            prompt: report.prompt, input: report.input, target: report.target,
          };
          this.store.saveInteraction(interaction);
          this.leave(run, 'waiting_user');
          type = 'run.waiting_user';
          data = { interactionId: interaction.id, ...(interaction.target && { target: interaction.target }) };
          break;
        }
        case 'succeeded':
          if (run.pendingEffect) throw new DomainError('OUTCOME_UNKNOWN', 'Effect must be confirmed first');
          data = { ...report.data, ...commit?.(run) };
          this.leave(run, 'succeeded');
          break;
        case 'failed':
          data = { ...report.data, code: report.code, retryable: report.retryable };
          if (report.exitCode !== undefined) data.exitCode = report.exitCode;
          if (run.pendingEffect) {
            Object.assign(data, commit?.(run));
            this.leave(run, 'waiting_user', 'RECONCILIATION_REQUIRED');
            type = 'run.reconciliation_required';
          } else if (report.retryable && (report.code === 'TRANSIENT' || report.code === 'RATE_LIMIT') && run.attempt < 3) {
            const retryAt = this.now() + 100 * 2 ** (run.attempt - 1);
            if (!run.deadline || retryAt < Date.parse(run.deadline)) {
              this.leave(run, 'queued');
              run.retryAt = retryAt;
              type = 'run.retry_scheduled';
              data.retryAt = this.iso(retryAt);
              break;
            }
            this.leave(run, 'failed', report.code);
          } else {
            this.leave(run, 'failed', report.code);
          }
          if (run.state === 'failed' && commit) Object.assign(data, commit(run));
          break;
        case 'cancelled':
          if (!run.cancelRequested) throw new DomainError('CONFLICT', 'Cancellation was not requested');
          this.finishCancellation(run);
          break;
      }
      if (delivery && (report.kind === 'succeeded' || report.kind === 'wait')) {
        parse(idSchema, delivery.id);
        if (this.store.delivery(delivery.id)) throw new DomainError('CONFLICT', 'Delivery already exists');
        this.store.saveDelivery({ ...delivery, runId: run.id, state: 'pending' });
        data.deliveryId = delivery.id;
      }
      const evidenced = report.kind === 'event' || report.kind === 'effect_confirmed';
      this.transition(run, type, data, evidenced ? report.origin ?? 'process' : 'process', evidenced ? report.evidenceRef : undefined);
      return { run, lease: this.lease(run, lease.workerId) };
    });
  }

  reply(input: unknown): RunReply {
    const answer = parse(replySchema, input);
    const key = JSON.stringify(['reply', answer.principal, answer.responseId]);
    const fingerprint = canonical(answer);
    return this.store.transaction(() => {
      const prior = this.replay<RunReply>(key, fingerprint);
      if (prior) return { ...prior, duplicate: true };
      const interaction = this.store.interaction(answer.interactionId);
      if (!interaction) throw new DomainError('NOT_FOUND', 'Interaction not found');
      if (interaction.principal !== answer.principal) throw new DomainError('DENIED', 'Wrong interaction principal');
      if (canonical(interaction.target ?? null) !== canonical(answer.target ?? null)) {
        throw new DomainError('CONFLICT', '回复的产物或条目已变化');
      }
      const run = this.run(interaction.runId);
      if (interaction.state !== 'open' || Date.parse(interaction.expiresAt) <= this.now() ||
          run.state !== 'waiting_user' || this.overdue(run)) {
        throw new DomainError('CONFLICT', 'Interaction is no longer open');
      }
      if (interaction.choices && !interaction.choices.some(choice => canonical(choice) === canonical(answer.value))) {
        throw new DomainError('INVALID_INPUT', 'Response is outside allowed choices');
      }
      validateReply(interaction, answer.value);
      const state = interaction.input?.kind === 'approval' && answer.value === false ? 'rejected' : 'answered';
      this.store.saveInteraction({ ...interaction, response: answer, state });
      if (state === 'answered') run.checkpoint = interaction.continuation;
      this.leave(run, state === 'rejected' ? 'cancelled' : 'queued', state === 'rejected' ? 'USER_REJECTED' : undefined);
      this.transition(run, `interaction.${state}`, {
        interactionId: interaction.id, responseId: answer.responseId, ...(interaction.target && { target: interaction.target }),
      }, 'user');
      const result = { runId: run.id, state: run.state, duplicate: false };
      this.remember(key, fingerprint, result);
      return result;
    });
  }

  interactions(principal: string) {
    return this.store.interactions(principal);
  }

  receive(input: unknown) {
    const inbound = parse(inboundSchema, input);
    const key = JSON.stringify(['inbound', inbound.channel, inbound.account, inbound.remoteId]);
    const fingerprint = canonical(inbound.payload);
    return this.store.transaction(() => {
      if (this.replay<boolean>(key, fingerprint)) return { duplicate: true };
      this.store.saveInbound(inbound);
      this.remember(key, fingerprint, true);
      return { duplicate: false };
    });
  }

  updateDelivery(id: string, state: 'sending' | 'accepted' | 'unknown' | 'failed',
                 details?: Pick<Delivery, 'receipt' | 'reason' | 'claimedUntil'>): Delivery {
    return this.store.transaction(() => {
      const entry = this.store.delivery(id);
      if (!entry) throw new DomainError('NOT_FOUND', 'Delivery not found');
      const expected = state === 'sending' ? 'pending' : 'sending';
      if (entry.state !== expected) throw new DomainError('CONFLICT', 'Delivery cannot transition from its current state');
      entry.state = state;
      if (state !== 'sending') delete entry.claimedUntil;
      Object.assign(entry, details);
      return this.writeDelivery(entry, `delivery.${state}`);
    });
  }

  claimDeliveryAttempt(id: string): Delivery {
    return this.store.transaction(() => {
      const entry = this.store.delivery(id);
      const now = this.now();
      if (!entry || entry.state !== 'pending' || (entry.retryAt ?? 0) > now) throw new DomainError('CONFLICT', 'Delivery cannot be claimed');
      entry.state = 'sending';
      entry.claimRef = randomUUID();
      entry.claimedUntil = now + 45_000;
      entry.firstSentAt ??= now;
      entry.attempt = (entry.attempt ?? 0) + 1;
      delete entry.retryAt;
      delete entry.reason;
      delete entry.settlementRef;
      return this.writeDelivery(entry, 'delivery.sending');
    });
  }

  settleDeliveryAttempt(id: string, claimRef: string, result: ChannelSettlement): Delivery {
    return this.store.transaction(() => {
      const entry = this.store.delivery(id);
      if (!entry || entry.claimRef !== claimRef) throw new DomainError('CONFLICT', 'Delivery claim changed');
      const fingerprint = createHash('sha256').update(canonical(result)).digest('hex');
      if (entry.settlementRef === fingerprint) return entry;
      const lateReceipt = result.state === 'accepted' && entry.state === 'unknown' && entry.reason === 'timeout' && !entry.settlementRef;
      if (entry.state !== 'sending' && !lateReceipt) throw new DomainError('CONFLICT', 'Delivery has a different outcome');
      const now = this.now();
      if (!lateReceipt && (entry.claimedUntil ?? 0) <= now && result.state !== 'accepted') {
        throw new DomainError('CONFLICT', 'Delivery claim expired');
      }
      entry.settlementRef = fingerprint;
      delete entry.claimedUntil;
      if (result.state === 'retry') {
        const retryAt = now + result.retryAfterMs;
        const withinWindow = (entry.attempt ?? 0) < 3 && retryAt <= (entry.firstSentAt ?? now) + 15 * 60_000;
        entry.state = withinWindow ? 'pending' : 'failed';
        entry.reason = result.reason;
        if (withinWindow) entry.retryAt = retryAt;
        return this.writeDelivery(entry, withinWindow ? 'delivery.retry_scheduled' : 'delivery.failed');
      }
      entry.state = result.state;
      entry.clientRef = result.clientRef;
      if (result.state === 'accepted') {
        entry.receipt = result.receipt;
        delete entry.reason;
      } else entry.reason = result.reason;
      return this.writeDelivery(entry, `delivery.${entry.state}`);
    });
  }

  expireDeliveryAttempt(id: string): Delivery | undefined {
    return this.store.transaction(() => {
      const entry = this.store.delivery(id);
      if (!entry || entry.state !== 'sending' || (entry.claimedUntil ?? Infinity) > this.now()) return undefined;
      entry.state = 'unknown';
      entry.reason = 'timeout';
      delete entry.claimedUntil;
      return this.writeDelivery(entry, 'delivery.unknown');
    });
  }

  recordDeliveryVisibility(id: string, evidenceRef: string): Delivery {
    return this.store.transaction(() => {
      const entry = this.store.delivery(id);
      if (!entry || (entry.state !== 'accepted' && entry.state !== 'unknown')) throw new DomainError('DENIED', 'Delivery is awaiting a result');
      if (entry.visibleConfirmedAt) return entry;
      entry.visibleConfirmedAt = this.iso();
      return this.writeDelivery(entry, 'delivery.visible_confirmed', evidenceRef);
    });
  }

  private writeDelivery(entry: Delivery, type: string, evidenceRef?: string) {
    this.store.saveDelivery(entry);
    this.transition(this.run(entry.runId), type, { deliveryId: entry.id, ...(entry.attempt && { attempt: entry.attempt }),
      ...(entry.receipt && { receipt: entry.receipt }), ...(entry.clientRef && { clientRef: entry.clientRef }),
      ...(entry.reason && { reason: entry.reason }), ...(entry.retryAt && { retryAt: this.iso(entry.retryAt) }) },
    evidenceRef ? 'user' : 'system', evidenceRef);
    return entry;
  }

  queueDelivery(runId: string, id: string, payload: Reply['value']) {
    parse(idSchema, id);
    return this.store.transaction(() => {
      const stored = this.store.delivery(id);
      if (stored) {
        if (stored.runId !== runId || canonical(stored.payload) !== canonical(payload)) {
          throw new DomainError('CONFLICT', 'Delivery ID has different payload');
        }
        return stored;
      }
      const run = this.run(runId);
      const delivery: Delivery = { id, runId, payload, state: 'pending' };
      this.store.saveDelivery(delivery);
      this.transition(run, 'delivery.pending', { deliveryId: id });
      return delivery;
    });
  }

  command(input: unknown): Run {
    const command = parse(commandSchema, input);
    const key = JSON.stringify(['command', command.runId, command.requestId]);
    const fingerprint = JSON.stringify(command);
    return this.store.transaction(() => {
      const prior = this.replay<Run>(key, fingerprint);
      if (prior) return prior;
      const run = this.run(command.runId);
      if (command.expectedRevision !== run.stateVersion || terminal.has(run.state) || this.overdue(run)) {
        throw new DomainError('CONFLICT', 'Run state changed');
      }
      let type: string;
      switch (command.action) {
        case 'cancel':
          run.cancelRequested = true;
          if (run.state === 'running') {
            type = 'run.cancel_requested';
          } else {
            this.closeInteraction(run.id, 'cancelled');
            this.finishCancellation(run);
            type = run.state === 'cancelled' ? 'run.cancelled' : 'run.reconciliation_required';
          }
          break;
        case 'pause':
          if (run.state !== 'queued' && run.state !== 'running') throw new DomainError('CONFLICT', 'Run cannot be paused');
          if (run.state === 'running') run.pauseRequested = true;
          else this.leave(run, 'paused');
          type = run.pauseRequested ? 'run.pause_requested' : 'run.paused';
          break;
        case 'resume':
          if (run.state !== 'paused') throw new DomainError('CONFLICT', 'Run is not paused');
          this.leave(run, 'queued');
          type = 'run.resumed';
          break;
      }
      this.transition(run, type, { reason: command.reason }, 'user');
      this.remember(key, fingerprint, run);
      return run;
    });
  }

  recover() {
    return this.store.transaction(() => {
      const changed: Run[] = [];
      for (const run of this.store.runs()) {
        if (terminal.has(run.state) || run.reason === 'RECONCILIATION_REQUIRED') continue;
        const interaction = run.state === 'waiting_user' ? this.store.openInteraction(run.id) : undefined;
        if (this.overdue(run) || (interaction && Date.parse(interaction.expiresAt) <= this.now())) {
          this.closeInteraction(run.id, 'expired');
          this.leave(run, run.pendingEffect ? 'waiting_user' : 'failed',
            run.pendingEffect ? 'RECONCILIATION_REQUIRED' : 'TIMEOUT');
          this.transition(run, run.pendingEffect ? 'run.reconciliation_required' : 'run.timed_out');
        } else if (run.state === 'running' && (run.leaseUntil ?? 0) <= this.now()) {
          if (run.cancelRequested) this.finishCancellation(run);
          else if (run.pendingEffect) this.leave(run, 'waiting_user', 'RECONCILIATION_REQUIRED');
          else if (run.pauseRequested) {
            delete run.pauseRequested;
            this.leave(run, 'paused');
          } else this.leave(run, 'queued');
          this.transition(run, 'run.lease_expired', { state: run.state });
        } else {
          continue;
        }
        changed.push(run);
      }
      return changed;
    });
  }

  run(id: string) {
    const run = this.store.run(id);
    if (!run) throw new DomainError('NOT_FOUND', 'Run not found');
    return run;
  }

  runs(taskId: string) {
    return this.store.runs(taskId);
  }

  events(runId: string, after = 0) {
    this.run(runId);
    return this.store.events(runId, after);
  }

  private replay<T>(key: string, fingerprint: string): T | undefined {
    const prior = this.store.intent(key);
    if (!prior) return undefined;
    if (prior.fingerprint !== fingerprint) throw new DomainError('CONFLICT', 'Idempotency key has different input');
    return JSON.parse(prior.result) as T;
  }

  private remember(key: string, fingerprint: string, value: unknown) {
    this.store.saveIntent(key, fingerprint, JSON.stringify(value));
  }

  private iso(time = this.now()) {
    return new Date(time).toISOString();
  }

  private overdue(run: Run) {
    return run.deadline !== undefined && Date.parse(run.deadline) <= this.now();
  }

  private lease(run: Run, workerId: string): Lease {
    return { runId: run.id, workerId, attempt: run.attempt, leaseEpoch: run.leaseEpoch, expectedSeq: run.stateVersion };
  }

  private leased(lease: Lease, allowCancel: boolean, heartbeat = false) {
    const run = this.run(lease.runId);
    if (run.state !== 'running' || lease.attempt !== run.attempt || lease.leaseEpoch !== run.leaseEpoch ||
        lease.workerId !== run.workerId || (run.leaseUntil ?? 0) <= this.now() || this.overdue(run) ||
        (run.cancelRequested && !allowCancel)) {
      throw new DomainError('STALE_LEASE', 'Run lease is no longer valid');
    }
    if (lease.expectedSeq > run.stateVersion || (!heartbeat && lease.expectedSeq !== run.stateVersion)) {
      throw new DomainError('CONFLICT', 'Run event sequence changed');
    }
    return run;
  }

  private leave(run: Run, state: Run['state'], reason?: string) {
    run.state = state;
    run.reason = reason;
    delete run.workerId;
    delete run.leaseUntil;
  }

  private finishCancellation(run: Run) {
    if (run.pendingEffect) this.leave(run, 'waiting_user', 'RECONCILIATION_REQUIRED');
    else this.leave(run, 'cancelled');
  }

  private closeInteraction(runId: string, state: 'expired' | 'cancelled') {
    const interaction = this.store.openInteraction(runId);
    if (interaction) this.store.saveInteraction({ ...interaction, state });
  }

  private transition(run: Run, type: string, data: EventData = {}, origin: RunEvent['origin'] = 'system',
                     evidenceRef?: string) {
    run.stateVersion++;
    this.store.saveRun(run);
    this.store.appendEvent(parse(eventSchema, {
      v: 1, eventId: randomUUID(), runId: run.id, seq: run.stateVersion, attempt: run.attempt,
      type, at: this.iso(), traceId: run.id, spanId: `attempt-${run.attempt}`, origin, evidenceRef,
      data: { ...data, state: run.state },
    }));
  }
}
