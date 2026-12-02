import { randomUUID } from 'node:crypto';
import { DomainError, parse } from '../../src/contracts/index.js';
import { studioMessageSchema, studioTargetSchema } from '../../src/contracts/studio.js';
import type { StudioPort, StudioSession, StudioStore, StudioTarget } from '../../src/contracts/studio.js';

export function createStudioSessions(store: StudioStore, visibleTargets: () => StudioTarget[],
                                     now: () => string, modelReady: () => boolean = () => false): StudioPort {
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

  return {
    targets(query) {
      const needle = query.trim().toLowerCase();
      return visibleTargets().filter(target => [target.title, target.taskId].some(value => value.toLowerCase().includes(needle)));
    },
    create(input) {
      const selected = parse(studioTargetSchema, input);
      return store.transaction(() => {
        const target = current(selected.taskId, selected.baseRevision);
        const draft: StudioSession = { id: randomUUID(), target, createdAt: now(),
          status: modelReady() ? 'model_ready' : 'needs_model_configuration', messages: [] };
        store.save(draft);
        return draft;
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
        current(draft.target.taskId, draft.target.baseRevision);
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
