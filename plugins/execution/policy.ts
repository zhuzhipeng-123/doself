import { DomainError } from '../../src/contracts/index.js';
import type { ModelProfile } from '../../src/contracts/execution.js';

export function selectModel(options: {
  profiles: readonly ModelProfile[];
  transport: ModelProfile['transport'];
  frequency: 'high' | 'low' | 'normal';
  calls: number;
  defaultId?: string;
  preferredId?: string;
  permittedFallbackIds?: readonly string[];
}): ModelProfile[] {
  if (options.calls === 0) return [];
  const { profiles, transport, frequency } = options;
  const favored = frequency === 'high' ? 'deepseek' : frequency === 'low' && options.calls === 1 ? 'agnes' : undefined;
  const first = options.preferredId ?? profiles.find(profile => profile.provider === favored &&
    profile.transport === transport)?.id ?? options.defaultId;
  const allowed = [...new Set([first, ...(options.permittedFallbackIds ?? [])])];
  const available = allowed.flatMap(id => {
    const profile = profiles.find(entry => entry.id === id && entry.transport === transport && entry.verified);
    return profile ? [{ ...profile }] : [];
  });
  if (!available.length) throw new DomainError('INCOMPATIBLE', 'No permitted verified model for the requested transport');
  return available;
}
