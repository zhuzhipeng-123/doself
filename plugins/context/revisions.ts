import { isDeepStrictEqual } from 'node:util';
import { DomainError, parse } from '../../src/contracts/index.js';
import { contextConfigureSchema, contextRestoreSchema, contextRevisionSchema } from '../../src/contracts/context.js';
import type { ContextAssemblyInput, ContextDiff, ContextModule, ContextOmission, ContextRevision, ContextStore,
  RunContextSnapshot } from '../../src/contracts/context.js';
import { assembleContext, contextSnapshotDigest } from './assemble.js';

const modulePrefix = 'configured:';
const empty = (taskId: string): ContextRevision => ({ taskId, revision: 0, modules: [] });

export function contextRevisions(store: ContextStore, hasTask: (id: string) => boolean, principal: string,
                                 now = () => new Date().toISOString()) {
  function requireTask(taskId: string) {
    if (!hasTask(taskId)) throw new DomainError('NOT_FOUND', '找不到任务 Context');
  }

  function current(taskId: string) {
    requireTask(taskId);
    return store.get(taskId) ?? empty(taskId);
  }

  function read(taskId: string, revision: number) {
    requireTask(taskId);
    parse(contextRevisionSchema, revision);
    if (revision === 0) return empty(taskId);
    const value = store.get(taskId, revision);
    if (!value) throw new DomainError('NOT_FOUND', '找不到 Context 修订');
    return value;
  }

  function update(taskId: string, expectedRevision: number, reason: string,
                  content: () => Pick<ContextRevision, 'modules' | 'restoredFrom'>) {
    return store.transaction(() => {
      const before = current(taskId);
      if (before.revision !== expectedRevision) throw new DomainError('CONFLICT', 'Context 修订已变化');
      const next = { taskId, revision: before.revision + 1, reason, author: principal, at: now(), ...content() };
      store.append(next);
      return next;
    });
  }

  function binding(taskId: string, runId: string) {
    requireTask(taskId);
    const value = store.binding(runId);
    if (value && value.taskId !== taskId) throw new DomainError('NOT_FOUND', '找不到该任务的 Run Context');
    return value;
  }

  return {
    current,
    read,
    history(taskId: string) {
      requireTask(taskId);
      return [...store.history(taskId), { taskId, revision: 0 }];
    },
    diff(taskId: string, from: number, to: number): ContextDiff {
      const first = read(taskId, from).modules;
      const second = read(taskId, to).modules;
      const before = new Map(first.map(module => [module.id, module]));
      const after = new Map(second.map(module => [module.id, module]));
      const ids = new Set([...before.keys(), ...after.keys()]);
      const changes = [...ids].flatMap(id => {
        const left = before.get(id);
        const right = after.get(id);
        return isDeepStrictEqual(left, right) ? [] : [{ id, before: left, after: right }];
      });
      return { taskId, from, to, orderBefore: [...before.keys()], orderAfter: [...after.keys()], changes };
    },
    configure(taskId: string, input: unknown) {
      const { expectedRevision, reason, modules } = parse(contextConfigureSchema, input);
      if (new Set(modules.map(module => module.id)).size !== modules.length) {
        throw new DomainError('INVALID_INPUT', 'Context 模块 ID 重复');
      }
      return update(taskId, expectedRevision, reason, () => ({ modules }));
    },
    restore(taskId: string, input: unknown) {
      const { expectedRevision, reason, revision } = parse(contextRestoreSchema, input);
      return update(taskId, expectedRevision, reason, () => ({ modules: read(taskId, revision).modules, restoredFrom: revision }));
    },
    pin(taskId: string, runId: string) {
      const prior = binding(taskId, runId);
      if (prior) return prior;
      const pinned = { taskId, runId, revision: current(taskId).revision };
      store.bind(pinned);
      return pinned;
    },
    assembleForRun({ runId, includeConfigured = false, ...input }: ContextAssemblyInput & { runId: string; includeConfigured?: boolean }) {
      const { taskId } = input;
      if (input.modules.some(module => module.id.startsWith(modulePrefix))) {
        throw new DomainError('INVALID_INPUT', '执行层 Context 模块使用了保留前缀');
      }
      const revision = binding(taskId, runId)?.revision ?? 0;
      const configured = read(taskId, revision).modules;
      const candidates: ContextModule[] = [...input.modules];
      const mandatory = [...input.mandatory];
      const omitted: ContextOmission[] = [];
      for (const module of configured) {
        const id = `${modulePrefix}${module.id}`;
        if (!module.enabled || !includeConfigured) {
          omitted.push({ id, revision, reason: module.enabled ? 'authorization' : 'disabled' });
          continue;
        }
        candidates.push({ id, revision, source: module.source, scope: { kind: 'task', taskId }, body: module.body });
        if (module.required) mandatory.push(id);
      }
      const result = assembleContext({ ...input, modules: candidates, mandatory });
      const snapshot = { ...result.snapshot, omitted: [...result.snapshot.omitted, ...omitted] };
      const digest = contextSnapshotDigest(snapshot);
      const record: RunContextSnapshot = { taskId, runId, revision, digest, snapshot };
      return { ...result, snapshot, digest, record };
    },
    saveAssembly(value: RunContextSnapshot) {
      const prior = binding(value.taskId, value.runId);
      if ((prior?.revision ?? 0) !== value.revision || value.snapshot.taskId !== value.taskId ||
          value.snapshot.transport !== 'unknown' || contextSnapshotDigest(value.snapshot) !== value.digest) {
        throw new DomainError('CONFLICT', 'Run Context 快照与冻结版本不匹配');
      }
      if (!prior) store.bind({ taskId: value.taskId, runId: value.runId, revision: 0 });
      store.record(value);
    },
    snapshots(taskId: string, runId: string) {
      binding(taskId, runId);
      return store.snapshots(taskId, runId);
    },
  };
}
