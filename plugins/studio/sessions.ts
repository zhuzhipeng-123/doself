import { randomUUID } from 'node:crypto';
import { DomainError, parse } from '../../src/contracts/index.js';
import { studioDraftSchema, studioMessageSchema, studioTargetSchema } from '../../src/contracts/studio.js';
import type { StudioPort, StudioSession, StudioStore, StudioTarget } from '../../src/contracts/studio.js';

export function createStudioSessions(store: StudioStore, visibleTargets: () => StudioTarget[],
                                     now: () => string, modelReady: () => boolean = () => false,
                                     newTaskAvailable: (id: string) => boolean = () => false): StudioPort {
  function session(id: string): StudioSession {
    const found = store.get(id);
    if (!found) throw new DomainError('NOT_FOUND', '工坊会话不存在');
    return { ...found, status: modelReady() ? 'model_ready' : 'needs_model_configuration' };
  }

  function current(taskId: string, baseRevision: number) {
    const target = visibleTargets().find(item => item.taskId === taskId);
    if (!target) throw new DomainError('DENIED', '当前任务不允许修改');
    if (target.baseRevision !== baseRevision) throw new DomainError('CONFLICT', '任务版本已变化，请重新选择目标');
    return target;
  }

  function save(target: StudioTarget): StudioSession {
    const draft: StudioSession = { id: randomUUID(), target, createdAt: now(),
      status: modelReady() ? 'model_ready' : 'needs_model_configuration', messages: [] };
    store.save(draft);
    return draft;
  }

  return {
    targets(query) {
      const needle = query.trim().toLowerCase();
      return visibleTargets().filter(target => [target.title, target.taskId].some(value => value.toLowerCase().includes(needle)));
    },
    create(input) {
      const selected = parse(studioTargetSchema, input);
      return store.transaction(() => save(current(selected.taskId, selected.baseRevision)));
    },
    createDraft(input) {
      const { taskId, title, timezone } = parse(studioDraftSchema, input);
      try { new Intl.DateTimeFormat('en', { timeZone: timezone }); }
      catch { throw new DomainError('INVALID_INPUT', '任务时区无效'); }
      return store.transaction(() => {
        if (!newTaskAvailable(taskId)) throw new DomainError('CONFLICT', '任务标识已占用');
        return save({ taskId, title, timezone, baseRevision: 0, enabled: false, kind: 'automation' });
      });
    },
    session,
    append(id, input) {
      const request = parse(studioMessageSchema, input);
      return store.transaction(() => {
        const draft = session(id);
        if (request.taskId !== draft.target.taskId || request.baseRevision !== draft.target.baseRevision) {
          throw new DomainError('CONFLICT', '会话的修改目标已经锁定');
        }
        if (draft.target.baseRevision === 0) {
          if (!newTaskAvailable(draft.target.taskId)) throw new DomainError('CONFLICT', '任务已发布，请重新选择活动版本');
        } else current(draft.target.taskId, draft.target.baseRevision);
        const existing = draft.messages.find(message => message.id === request.requestId);
        if (existing) {
          if (existing.text !== request.text) throw new DomainError('CONFLICT', '消息标识已用于不同内容');
          return draft;
        }
        draft.messages.push({ id: request.requestId, text: request.text, at: now() });
        store.save(draft);
        return draft;
      });
    },
  };
}
