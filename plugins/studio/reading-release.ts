import { randomUUID } from 'node:crypto';
import { DomainError, parse } from '../../src/contracts/index.js';
import { defaultReadingEdition, localPrincipal, readingEditionKey, readingEditionPolicySchema, readingIsolationKey, readingTaskId } from '../../src/contracts/reading.js';
import type { ReadingEditionPolicy, ReadingIsolationBinding } from '../../src/contracts/reading.js';
import { studioDecisionSchema } from '../../src/contracts/studio.js';
import type { StudioCandidate, StudioChange, StudioPort, StudioRelease, StudioReleasePort, StudioReleaseStore, StudioTaskRevisions } from '../../src/contracts/studio.js';
import { studioDigest } from './evaluate-reading.js';
import type { readingEvaluator } from './evaluate-reading.js';

function candidateDigest(candidate: Pick<StudioCandidate, 'sessionId' | 'taskId' | 'baseRevision' | 'baseline' | 'proposed' | 'isolation'>) {
  return studioDigest({
    sessionId: candidate.sessionId, taskId: candidate.taskId, baseRevision: candidate.baseRevision,
    baseline: candidate.baseline, proposed: candidate.proposed,
    ...(candidate.isolation && { isolation: candidate.isolation }),
  });
}

export function createReadingReleases(
  store: StudioReleaseStore, sessions: StudioPort, tasks: StudioTaskRevisions,
  evaluate: ReturnType<typeof readingEvaluator>, now: () => string,
  isIsolatedCompatible?: (binding: ReadingIsolationBinding, policy: ReadingEditionPolicy) => boolean,
): StudioReleasePort {
  function available(taskId: string) {
    if (taskId !== readingTaskId || !sessions.targets('').some(target => target.taskId === taskId)) {
      throw new DomainError('DENIED', '当前任务不支持这类设置');
    }
    return tasks.task(taskId);
  }

  function checkedCandidate(id: string, input: unknown) {
    const decision = parse(studioDecisionSchema, input);
    const candidate = store.candidate(id);
    if (!candidate) throw new DomainError('NOT_FOUND', '候选不存在');
    available(candidate.taskId);
    if (candidate.digest !== candidateDigest(candidate) || candidate.digest !== decision.candidateDigest ||
        candidate.evaluation.ref !== decision.evidenceRef) {
      throw new DomainError('CONFLICT', '候选或评测证据已变化');
    }
    return { candidate, decision };
  }

  function withStatus(candidate: StudioCandidate): StudioChange {
    return { ...candidate, releases: store.decisions(candidate.id), activeRevision: tasks.task(candidate.taskId).revision };
  }

  function decide(operation: StudioRelease['operation'], id: string, input: unknown) {
    const { candidate, decision } = checkedCandidate(id, input);
    const records = store.decisions(id);
    const existing = records.find(record => record.operation === operation);
    if (existing) {
      if (decision.expectedRevision !== existing.fromRevision) throw new DomainError('CONFLICT', '审批版本不匹配');
      return existing;
    }
    const base = tasks.taskRevision(candidate.taskId, candidate.baseRevision);
    let spec = base;
    if (operation === 'approve') {
      if (decision.expectedRevision !== candidate.baseRevision) throw new DomainError('CONFLICT', '候选基线已变化');
      if (base.settings?.[readingIsolationKey] !== undefined && !candidate.isolation) {
        throw new DomainError('DENIED', '隔离版本需要具备独立执行证明的候选');
      }
      if (candidate.isolation && !isIsolatedCompatible?.(candidate.isolation, candidate.proposed)) {
        throw new DomainError('CONFLICT', 'Windows 隔离运行时需要重新确认');
      }
      const evaluation = evaluate(candidate.digest, candidate.baseline, candidate.proposed);
      if (!candidate.evaluation.passed || !evaluation.passed || evaluation.ref !== decision.evidenceRef) {
        throw new DomainError('CONFLICT', '候选需要重新通过受信评测');
      }
      spec = { ...base, settings: { ...base.settings, [readingEditionKey]: candidate.proposed,
        ...(candidate.isolation && { [readingIsolationKey]: { version: candidate.isolation.version,
          candidateHash: candidate.isolation.candidateHash, environmentRef: candidate.isolation.environmentRef } }) } };
    } else {
      const published = records.find(record => record.operation === 'approve');
      if (!published || decision.expectedRevision !== published.revision) {
        throw new DomainError('CONFLICT', '只能回退当前候选发布的修订');
      }
    }
    let release: StudioRelease | undefined;
    tasks.changeTask(candidate.taskId, decision.expectedRevision, spec, task => {
      release = { operation, candidateId: id, taskId: task.id, fromRevision: decision.expectedRevision,
        revision: task.revision, candidateDigest: candidate.digest, evidenceRef: candidate.evaluation.ref, actor: localPrincipal, at: now() };
      store.saveDecision(release);
    });
    return release!;
  }

  return {
    list(sessionId) {
      const session = sessions.session(sessionId);
      available(session.target.taskId);
      return store.candidates(sessionId).map(withStatus);
    },
    prepare(sessionId, input, record, isolation) {
      const proposed = parse(readingEditionPolicySchema, input);
      return store.transaction(() => {
        const { target } = sessions.session(sessionId);
        const current = available(target.taskId);
        if (current.revision !== target.baseRevision) throw new DomainError('CONFLICT', '任务版本已变化，请重新选择目标');
        const setting = tasks.taskRevision(current.id, current.revision).settings?.[readingEditionKey];
        const baseline = setting === undefined ? defaultReadingEdition : parse(readingEditionPolicySchema, setting);
        if (isolation && !isIsolatedCompatible?.(isolation, proposed)) throw new DomainError('CONFLICT', '候选隔离证据不匹配');
        const payload = { sessionId, taskId: current.id, baseRevision: current.revision, baseline, proposed, isolation };
        if (studioDigest(baseline) === studioDigest(proposed)) throw new DomainError('INVALID_INPUT', '候选设置与当前版本相同');
        const digest = candidateDigest(payload);
        const candidate = { ...payload, id: randomUUID(), createdAt: now(), digest, evaluation: evaluate(digest, baseline, proposed) };
        store.saveCandidate(candidate);
        record?.(candidate);
        return withStatus(candidate);
      });
    },
    approve: (id, input) => decide('approve', id, input),
    rollback: (id, input) => decide('rollback', id, input),
  };
}
