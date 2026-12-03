import { z } from 'zod';
import { idSchema } from './index.js';
import type { InteractionView, Reply, Run, RunCommand, Task } from './control.js';
import type { RunEvent } from './index.js';
import type { CapabilityEntry, CapabilityKind } from './capabilities.js';
import type { StudioPort } from './studio.js';

export const readingTaskId = 'reading';
export const feedCapability = 'fetch-feed@1';
export const feedImplementationVersion = '1.2.0';
export const localPrincipal = 'local';
export const readingEditionKey = 'readingEdition';
export const readingIsolationKey = 'readingIsolation';
export const readingEditionPolicySchema = z.strictObject({
  limit: z.number().int().min(1).max(1600).nullable(),
  savedFirst: z.boolean(),
});
export type ReadingEditionPolicy = z.infer<typeof readingEditionPolicySchema>;
export const defaultReadingEdition: Readonly<ReadingEditionPolicy> = Object.freeze({ limit: null, savedFirst: false });
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const readingIsolationSchema = z.strictObject({ version: z.literal(1), candidateHash: sha256, environmentRef: sha256 });
export type ReadingIsolationBinding = z.infer<typeof readingIsolationSchema>;
export type ReadingOrderInput = { count: number; saved: number[] };
export type ReadingOrderEvidence = { input: ReadingOrderInput; selected: number[]; ref: string };

export const feedRequestSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/ }),
  etag: z.string().max(1000).optional(),
  lastModified: z.string().max(1000).optional(),
  originalLinks: z.boolean().optional(),
});
export type FeedRequest = z.infer<typeof feedRequestSchema>;

export const feedItemSchema = z.strictObject({
  key: z.string().max(2000),
  title: z.string().max(500),
  url: z.string().max(4000),
  originalUrl: z.string().max(4000).optional(),
  excerpt: z.string().max(6000),
  publishedAt: z.string().nullable(),
  github: z.array(z.string().max(4000)).max(10),
});
export type FeedItem = z.infer<typeof feedItemSchema>;

export const feedResultSchema = z.strictObject({
  status: z.enum(['updated', 'empty', 'not_modified', 'failed', 'catalog']),
  httpStatus: z.number().int().nullable(),
  items: z.array(feedItemSchema).max(200),
  exitCode: z.number().int().nullable(),
  hash: z.string().nullable(),
  error: z.string().nullable(),
  etag: z.string().max(1000).optional(),
  lastModified: z.string().max(1000).optional(),
  retryAfter: z.string().max(100).optional(),
});
export type FeedResult = z.infer<typeof feedResultSchema>;
export const readingSectionSchema = z.enum(['wechat', 'news']);
export type ReadingSection = z.infer<typeof readingSectionSchema>;
export type WechatAccount = {
  id: string; name: string; articleUrl: string; articleTitle?: string; verified: boolean; imported: boolean;
};
export const wechatImportSchema = z.strictObject({
  url: z.string().trim().min(1).max(4000), name: z.string().trim().max(100).optional(), title: z.string().trim().max(500).optional(),
});
export type WechatImport = z.infer<typeof wechatImportSchema>;
export type FeedSource = { id: string; name: string; url: string; section?: ReadingSection; originalLinks?: boolean };
export type SourceStatus = {
  source: FeedSource;
  status: FeedResult['status'];
  fetchedAt: string;
  lastSuccessAt: string | null;
  httpStatus: number | null;
  hash: string | null;
  exitCode: number | null;
  error: string | null;
};

export type ArticleSource = {
  id: string;
  name: string;
  feedUrl?: string;
  originalUrl: string;
  itemKey: string;
  fetchedAt: string;
  section?: ReadingSection;
};
export type EditionItem = FeedItem & { articleId: string; sources: ArticleSource[] };
export type Article = EditionItem & {
  saved: boolean;
  readLater: boolean;
  readAt: string | null;
  collectionRef: ArticleRef;
};
export type ArticleRef = { artifactId: string; itemKey: string };
export type Edition = {
  id: string; runId: string; revision: number; createdAt: string; hash: string; articles: Article[];
};
export const readingActionSchema = z.strictObject({
  artifactId: idSchema, itemKey: idSchema,
  action: z.enum(['save', 'readLater', 'read']), value: z.boolean(),
});
export type ReadingAction = z.infer<typeof readingActionSchema>;
export type FeedSnapshot = { source: FeedSource; result: FeedResult };
export type ReadingView = {
  task: Task;
  runs: Run[];
  latest: Edition | null;
  sources: SourceStatus[];
  saved: Article[];
  later: Article[];
  sections: ReadingSection[];
  manualWechat: Article[];
  reminders: Array<{ articleId: string; title: string; dueAt: string }>;
};

export interface ReadingHttpPort {
  overview(): Promise<import('./overview.js').WorkspaceOverview>;
  dshWeb: import('./dsh-web.js').DshWebPort;
  modelPolicies: {
    providers(): import('./models.js').ProviderReadiness[];
    read(taskId: string): import('./models.js').TaskModelPolicy;
    update(taskId: string, input: unknown): import('./models.js').TaskModelPolicy;
  };
  studio: StudioPort;
  studioAutomation: import('./studio.js').StudioAutomationPort;
  development: import('./studio.js').StudioDevelopmentPort;
  memory: import('./memory.js').MemoryHttpPort;
  memoryRetriever: import('./memory.js').MemoryRetriever;
  context: import('./context.js').ContextConfigurationPort;
  evolution: Pick<import('./evolution.js').EvolutionService, 'prepare' | 'state' | 'listPlans' | 'setPlanActivation'>;
  briefings: import('./briefing.js').BriefingPort;
  dream: import('./dream.js').DreamPort;
  channels: import('./channel.js').ChannelPort;
  tasks: import('./tasks.js').TaskCatalogPort;
  planner: import('./tasks.js').PlannerTaskPort;
  releases: import('./studio.js').StudioReleasePort;
  interactions(): InteractionView[];
  respond(id: string, input: Omit<Reply, 'principal' | 'interactionId'>): { runId: string; state: Run['state']; duplicate: boolean };
  view(): ReadingView;
  run(idempotencyKey: string): { run: Run; disposition: string };
  evidence(id: string): { run: Run; events: RunEvent[]; edition: Edition | null; observerFailures: number;
    feedback?: import('./evolution.js').RunFeedback | null;
    agent?: { execution: import('./agent-task.js').AgentExecution; reply: import('./agent-task.js').AgentReply | null };
    briefing?: import('./briefing.js').Briefing; newsEditorial?: { runId?: string };
    newsSources?: import('./briefing.js').NewsCollectionSource[] };
  saveFeedback(id: string, input: import('./evolution.js').RunFeedbackInput): import('./evolution.js').RunFeedback;
  cancel(id: string, input: Pick<RunCommand, 'requestId' | 'expectedRevision'>): Run;
  events(id: string, cursor: number): { run: Run; events: RunEvent[] };
  capabilities(kind?: CapabilityKind, query?: string): CapabilityEntry[];
  checkCapability(id: string, idempotencyKey: string): { run: Run; disposition: string };
  update(action: ReadingAction): void;
  add(url: string, title?: string, section?: ReadingSection): void;
  searchWechat(query: string): WechatAccount[];
  importWechat(input: WechatImport): Promise<WechatAccount>;
}
