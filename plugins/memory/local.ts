import { DomainError } from '../../src/contracts/index.js';
import type { MemoryAccess, MemoryHttpPort } from '../../src/contracts/memory.js';
import type { memoryRevisions } from './revisions.js';

export function localMemory(memory: ReturnType<typeof memoryRevisions>, hasTask: (id: string) => boolean,
                            principal: string): MemoryHttpPort {
  function access(scope: string): MemoryAccess {
    if (scope !== 'global' && !hasTask(scope)) throw new DomainError('NOT_FOUND', '找不到任务记忆');
    return { principal, taskId: scope === 'global' ? '' : scope, readGlobal: scope === 'global', writeGlobal: scope === 'global' };
  }
  return {
    list(scope, query) { return memory.search(access(scope), query, true); },
    previous(scope, id, revision) { return memory.read(access(scope), id, revision); },
    change(scope, input) {
      const granted = access(scope);
      switch (input.action) {
        case 'add': return memory.add(granted, scope === 'global' ? { kind: 'global' } : { kind: 'task', taskId: scope }, input.claim);
        case 'correct': return memory.correct(granted, input.id, input.baseRevision, input.claim);
        case 'disable': return memory.setStatus(granted, input.id, input.baseRevision, 'disabled');
        case 'delete': return memory.setStatus(granted, input.id, input.baseRevision, 'deleted');
        case 'restore': return memory.restore(granted, input.id, input.baseRevision, input.revision);
      }
    },
  };
}
