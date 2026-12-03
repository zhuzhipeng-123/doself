import { createHash } from 'node:crypto';
import { officialChatEndpoints } from '../adapters/models/openai-chat.js';
import type { ModelCatalogConfig, ModelConnection } from '../adapters/models/openai-chat.js';
import type { ModelProvider, TaskModelPolicy } from '../contracts/models.js';

export const configurationRef = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function providerFor(connection: ModelConnection): ModelProvider | undefined {
  const host = URL.parse(connection.endpoint)?.hostname ?? '';
  if (/^deepseek(?:$|[\s._-])/i.test(connection.provider) || host === 'api.deepseek.com') return 'deepseek';
  if (/^agnes(?:$|[\s._-])/i.test(connection.provider) || ['agnes-ai.com', 'agnes-ai.cn'].some(domain =>
    host === domain || host.endsWith(`.${domain}`))) return 'agnes';
  return undefined;
}

export function permittedModel(policy: TaskModelPolicy, connection: ModelConnection) {
  const provider = providerFor(connection);
  return provider ? policy.allowed.includes(provider) && (policy.models?.[provider]?.includes(connection.model) ?? true) : policy.revision === 0;
}

export function selectConnection<T extends { connection: ModelConnection }>(policy: TaskModelPolicy,
    candidates: readonly T[], defaultProvider?: ModelProvider, ready: (candidate: T) => boolean = () => true): T | undefined {
  const allowed = candidates.filter(candidate => permittedModel(policy, candidate.connection) && ready(candidate));
  if (policy.preferred) return allowed.find(({ connection }) => providerFor(connection) === policy.preferred &&
    (!policy.preferredModel || connection.model === policy.preferredModel));
  const favored = policy.frequency === 'high' ? 'deepseek' : policy.frequency === 'low' ? 'agnes' : defaultProvider;
  return (favored && allowed.find(item => providerFor(item.connection) === favored)) || allowed[0];
}

export function registeredModels(config?: ModelCatalogConfig) {
  return (config?.profiles ?? []).map(profile => ({ ...profile,
    connection: { ...profile.connection, endpoint: officialChatEndpoints[profile.connection.provider] } }));
}
