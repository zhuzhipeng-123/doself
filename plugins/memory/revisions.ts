import { randomUUID } from 'node:crypto';
import { DomainError, parse } from '../../src/contracts/index.js';
import { memoryClaimSchema, memoryScopeSchema } from '../../src/contracts/memory.js';
import type { MemoryAccess, MemoryRevision, MemoryScope, MemoryStatus, MemoryStore } from '../../src/contracts/memory.js';

export function memoryRevisions(store: MemoryStore, now = () => new Date().toISOString()) {
  function read(access: MemoryAccess, id: string, revision?: number) {
    const value = store.get(access, id, revision);
    if (!value) throw new DomainError('NOT_FOUND', '记忆不存在');
    return value;
  }

  function writable(access: MemoryAccess, scope: MemoryScope) {
    if (scope.kind === 'global' ? !access.readGlobal || !access.writeGlobal : scope.taskId !== access.taskId) {
      throw new DomainError('DENIED', '当前作用域不能更改这条记忆');
    }
  }

  function update(access: MemoryAccess, id: string, baseRevision: number, edit: (value: MemoryRevision) => MemoryRevision,
                  record?: (value: MemoryRevision) => void) {
    return store.transaction(() => {
      const current = read(access, id);
      writable(access, current.scope);
      if (current.revision !== baseRevision) throw new DomainError('CONFLICT', '记忆修订已变化');
      const next = { ...edit(current), revision: current.revision + 1, author: access.principal, at: now() };
      store.append(next);
      record?.(next);
      return next;
    });
  }

  return {
    read,
    search(access: MemoryAccess, query = '', includeInactive = false) {
      const needle = query.trim().toLowerCase();
      const candidates = store.matchingHeads?.(access, needle) ?? store.heads(access);
      return candidates.filter(value =>
        (includeInactive || value.status === 'active') && value.body.toLowerCase().includes(needle));
    },
    add(access: MemoryAccess, inputScope: unknown, input: unknown) {
      const scope = parse(memoryScopeSchema, inputScope);
      writable(access, scope);
      const claim = parse(memoryClaimSchema, input);
      const value: MemoryRevision = { ...claim, id: randomUUID(), scope, status: 'active', revision: 1,
        author: access.principal, at: now() };
      return store.transaction(() => { store.append(value); return value; });
    },
    correct(access: MemoryAccess, id: string, baseRevision: number, input: unknown, record?: (value: MemoryRevision) => void) {
      const claim = parse(memoryClaimSchema, input);
      return update(access, id, baseRevision, value => ({ ...value, ...claim, restoredFrom: undefined }), record);
    },
    setStatus(access: MemoryAccess, id: string, baseRevision: number, status: Exclude<MemoryStatus, 'active'>,
              record?: (value: MemoryRevision) => void) {
      return update(access, id, baseRevision, value => ({ ...value, status, restoredFrom: undefined }), record);
    },
    restore(access: MemoryAccess, id: string, baseRevision: number, revision: number, record?: (value: MemoryRevision) => void) {
      return update(access, id, baseRevision, () => ({ ...read(access, id, revision), restoredFrom: revision }), record);
    },
  };
}
