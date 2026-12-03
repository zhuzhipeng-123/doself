import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DomainError, parse } from '../contracts/index.js';
import type { RunEvent } from '../contracts/index.js';
import { feedCapability, feedResultSchema, localPrincipal, readingEditionPolicySchema, readingIsolationKey, readingIsolationSchema, readingTaskId } from '../contracts/reading.js';
import type { FeedRequest, FeedResult, FeedSnapshot, FeedSource, ReadingHttpPort, ReadingOrderEvidence, ReadingSection } from '../contracts/reading.js';
import type { CandidateSandbox } from '../contracts/sandbox.js';
import { Kernel } from '../kernel/index.js';
import { Control } from '../control/index.js';
import { SqliteControlStore } from '../adapters/storage/control.js';
import { ReadingStore } from '../adapters/storage/reading.js';
import { runFeedCli } from '../adapters/http/reading/feed.js';
import { readWechatArticle } from '../adapters/http/reading/wechat.js';
import { khazixAccount, publicWechatDirectory, searchWechatAccounts, wechatOriginal } from '../../plugins/reading/wechat.js';
import { chooseEdition, defaultSources, feedPlugin, normalizeArticleUrl, sectionForItem, wechatCatalog, wechatCatalogId } from '../../plugins/reading/index.js';
import { capabilityDirectory, feedCheckTaskId } from '../../plugins/capabilities/index.js';
import { createStudioSessions } from '../../plugins/studio/sessions.js';
import { createReadingReleases } from '../../plugins/studio/reading-release.js';
import { readingEvaluator } from '../../plugins/studio/evaluate-reading.js';
import { isolatedReading } from '../../plugins/studio/isolated-reading.js';
import { isolatedAutomation } from '../../plugins/studio/isolated-automation.js';
import { automationReleases } from '../../plugins/studio/automation-release.js';
import { automationBindingSchema, automationSettingKey } from '../contracts/automation.js';
import { memoryRevisions } from '../../plugins/memory/revisions.js';
import { localMemory } from '../../plugins/memory/local.js';
import { contextRevisions } from '../../plugins/context/revisions.js';
import { createSqliteContextStore } from '../adapters/storage/context.js';
import { sqliteMemoryStore } from '../adapters/storage/memory.js';
import type { MemoryHttpPort, MemoryRetriever } from '../contracts/memory.js';
import { newsEditorTaskId, newsTaskId, offerProbeTaskId, offersTaskId } from '../contracts/briefing.js';
import type { BriefingKind, OfferIssue, OffersConfig } from '../contracts/briefing.js';
import { sqliteBriefings } from '../adapters/storage/briefings.js';
import { dailySlots } from '../../plugins/scheduler/index.js';
import { dreamTaskId } from '../contracts/dream.js';
import { sqliteDream } from '../adapters/storage/dream.js';
import { composeDreaming } from './dream.js';
import { channelDeliverySchema, channelDemoTaskId } from '../contracts/channel.js';
import type { ChannelDeliveryPayload, ChannelName, ChannelRoute } from '../contracts/channel.js';
import { sqliteChannels } from '../adapters/storage/channels.js';
import { dispatchChannel } from '../control/interaction/channel.js';
import { sqliteStudioDevelopment } from '../adapters/storage/studio-development.js';
import { createBudgetLedger } from '../adapters/storage/budget.js';
import { openAiChat } from '../adapters/models/openai-chat.js';
import type { AgentModelConfig, DreamModelConfig, ModelCatalogConfig, OfferModelConfig, StudioModelConfig } from '../adapters/models/openai-chat.js';
import { runStudioDevelopment } from './studio-development.js';
import { composeEvolution } from './evolution.js';
import type { EvolutionRule } from '../contracts/evolution.js';
import { composeOffers } from './offers.js';
import { createSqliteStudioStore } from '../adapters/storage/studio.js';
import { createSqliteStudioReleaseStore } from '../adapters/storage/studio-release.js';
import type { Run, TaskSpec } from '../contracts/control.js';
import type { CapabilityEntry } from '../contracts/capabilities.js';
import type { StudioAutomationCandidate, StudioAutomationPort, StudioDevelopmentJob, StudioPort, StudioReleasePort, StudioTarget } from '../contracts/studio.js';
import { localTaskBinding } from '../contracts/tasks.js';
import type { LocalTaskModule } from '../contracts/tasks.js';
import { localTaskTimeoutMs, prepareLocalTasks, requireLocalBinding, runLocalTask } from './local-tasks.js';
import { agentCreateSchema, agentSettingKey, agentSettingsSchema, agentUpdateSchema } from '../contracts/agent-task.js';
import { sqliteAgentRuns } from '../adapters/storage/agent-runs.js';
import { agentTaskSpec, composeAgentTasks } from './agent-tasks.js';
import { inspectDshInstallation } from '../adapters/harness/dsh-install.js';
import { createDshWeb } from '../adapters/harness/dsh-web.js';
import type { OverviewRun, OverviewTask } from '../contracts/overview.js';
import type { ModelProvider } from '../contracts/models.js';
import { modelProviderSchema } from '../contracts/models.js';
import { sqliteModelPolicies } from '../adapters/storage/model-policies.js';
import { configurationRef, permittedModel, providerFor, registeredModels, selectConnection } from './model-routing.js';

const isRetiredTask = (id: string) => id === newsTaskId || id === newsEditorTaskId || id.startsWith('rss-');
const studioTaskId = 'studio-development';
const taskIds = [readingTaskId, feedCheckTaskId, offersTaskId, channelDemoTaskId, studioTaskId, offerProbeTaskId];
const reservedTask = (id: string) => taskIds.includes(id) || id === dreamTaskId || id.startsWith('dream-scope-') || isRetiredTask(id);

export async function createReadingApp(options: {
  filename: string;
  sources?: FeedSource[];
  now?: () => number;
  collect?: (request: FeedRequest) => Promise<FeedResult>;
  onError?: (error: unknown) => void;
  lockDigest?: string;
  observer?: (event: RunEvent) => void | Promise<void>;
  offers?: OffersConfig;
  briefingHour?: number;
  dreamHour?: number;
  dreamAutoMerge?: boolean;
  dreamModel?: DreamModelConfig;
  scheduleChannel?: ChannelName;
  studioModel?: StudioModelConfig;
  agentModel?: AgentModelConfig;
  modelCatalog?: ModelCatalogConfig;
  offerModel?: OfferModelConfig;
  sandbox?: CandidateSandbox;
  localTasks?: readonly LocalTaskModule[];
  memoryRetriever?: MemoryRetriever;
  evolutionRules?: readonly EvolutionRule[];
  preview?: boolean;
  dshWebPort?: number;
}) {
  const localTasks = prepareLocalTasks(options.localTasks ?? [], reservedTask);
  const dshWeb = createDshWeb(options.filename, options.dshWebPort ?? 4791);
  const store = new SqliteControlStore(options.filename);
  const readings = new ReadingStore(store.db, normalizeArticleUrl, chooseEdition, sectionForItem);
  const kernel = new Kernel();
  const now = options.now ?? Date.now;
  const at = () => new Date(now()).toISOString();
  const control = new Control(store, { now });
  const sources = options.sources ?? defaultSources;
  const sections = [...new Set(sources.flatMap(source => source.section ? [source.section] : []))];
  const localCatalogId = options.sources ? undefined : wechatCatalogId;
  const remoteSources = sources.filter(source => source.id !== localCatalogId);
  const errorHandler = options.onError ?? (error => console.error('Reading worker:', error));
  const worker = `reading-${randomUUID()}`;
  const inFlight = new Map<string, Promise<void>>();
  const observerCursors = new Map<string, number>();
  let observerFailures = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let studio: StudioPort;
  let releases: StudioReleasePort;
  let studioAutomation: StudioAutomationPort;
  let evolution: ReturnType<typeof composeEvolution>;
  let memory: MemoryHttpPort;
  let context: ReturnType<typeof contextRevisions>;
  let briefings: ReturnType<typeof sqliteBriefings>;
  let offers: ReturnType<typeof composeOffers>;
  let dream: ReturnType<typeof composeDreaming>;
  let channels: ReturnType<typeof sqliteChannels>;
  let development: ReturnType<typeof sqliteStudioDevelopment>;
  let budget: ReturnType<typeof createBudgetLedger>;
  let agents: ReturnType<typeof composeAgentTasks>;
  const isolated = options.sandbox && isolatedReading(options.sandbox);
  const automationSandbox = options.sandbox && isolatedAutomation(options.sandbox);
  const memoryRetriever = options.memoryRetriever ?? 'scan';
  const profiles = registeredModels(options.modelCatalog);
  const defaultProvider = options.modelCatalog?.defaultProvider;
  const agentProfiles: AgentModelConfig[] = [...(options.agentModel ? [options.agentModel] : []), ...profiles.map(profile => ({
    connection: profile.connection, authorizedTaskIds: profile.authorizedTaskIds,
    authorizedConfiguredContextTaskIds: profile.authorizedConfiguredContextTaskIds,
    defaultHarness: 'direct' as const, codexExecutable: profile.codexExecutable,
  }))];
  const studioProfiles: StudioModelConfig[] = [...(options.studioModel ? [options.studioModel] : []), ...profiles
    .filter(profile => profile.authorizedTaskIds.includes(studioTaskId))
    .map(profile => ({ ...profile.connection, authorizedToSendStudioRequests: true as const,
      harness: profile.studioHarness, codexExecutable: profile.codexExecutable,
      authorizedConfiguredContextTaskIds: profile.authorizedConfiguredContextTaskIds }))];
  const studioChoices = studioProfiles.map(model => ({ model, connection: model, chat: openAiChat(model), hash: configurationRef(model) }));
  const dreamProfiles: DreamModelConfig[] = [...(options.dreamModel ? [options.dreamModel] : []),
    ...profiles.filter(profile => profile.authorizedMemoryScopes?.length).map(profile => ({ connection: profile.connection,
      authorizedMemoryScopes: profile.authorizedMemoryScopes!, authorizedConfiguredContextScopes: profile.authorizedConfiguredContextScopes }))];
  const policies = sqliteModelPolicies(store.db, work => store.transaction(work), id => {
    if (isRetiredTask(id)) throw new DomainError('DENIED', '任务已暂停');
    return control.task(id);
  });
  function studioChoice(frozen?: string) {
    const policy = policies.read(studioTaskId);
    return frozen ? studioChoices.find(item => item.hash === frozen && permittedModel(policy, item.connection)) :
      selectConnection(policy, studioChoices, defaultProvider, item => item.chat.configured());
  }
  const registeredTaskIds = new Set<string>();
  const automationIds = new Set<string>();
  const agentIds = new Set<string>();
  const newTaskAvailable = (id: string) => id !== 'global' && !reservedTask(id) && !store.task(id);
  const timezone = 'Asia/Singapore';
  let schedulerCursor = now() - 86_400_000;
  let moduleSchedulerCursor = schedulerCursor;
  let dreamCursor = schedulerCursor;

  function ensureTask(taskId: string, title: string, capability = feedCapability, settings?: TaskSpec['settings']) {
    try {
      control.task(taskId);
    } catch (error) {
      if (!(error instanceof DomainError) || error.code !== 'NOT_FOUND') throw error;
      try {
        control.createTask(taskId, { title, kind: 'automation', timezone,
          steps: [{ id: capability === feedCapability ? 'fetch' : 'review', kind: 'deterministic', capability }], modelBudget: 0, settings });
      } catch (createError) {
        if (!(createError instanceof DomainError) || createError.code !== 'CONFLICT') throw createError;
      }
    }
  }

  function ensureModelTask(id: string, title: string, capability: string,
                           execution?: { harness: 'direct' | 'dsh' | 'codex'; configurationHash: string; profile: string }) {
    const spec: TaskSpec = { title, kind: 'agent', timezone, modelBudget: 1,
      steps: [{ id: 'infer', kind: execution && execution.harness !== 'direct' ? 'harness' : 'model', capability }],
      ...(execution && { settings: { execution } }) };
    const current = store.task(id);
    if (current) {
      const active = control.taskRevision(id, current.revision);
      if (JSON.stringify(active.settings?.execution) !== JSON.stringify(execution)) {
        try { control.changeTask(id, current.revision, spec); }
        catch (error) {
          if (!(error instanceof DomainError) || error.code !== 'CONFLICT' || JSON.stringify(execution) !==
              JSON.stringify(control.taskRevision(id, control.task(id).revision).settings?.execution)) throw error;
        }
      }
      return;
    }
    try {
      control.createTask(id, spec);
    } catch (error) { if (!(error instanceof DomainError && error.code === 'CONFLICT')) throw error; }
  }
  function ensureStudioTask(choice = studioChoice()) {
    const harness = choice?.model.harness;
    ensureModelTask(studioTaskId, '工坊候选生成', harness === 'codex' ? 'codex-policy@1'
      : harness === 'dsh' ? 'dsh-policy@1' : 'studio-model@1',
    choice && { harness: choice.model.harness, configurationHash: choice.hash, profile: choice.chat.profile.id });
  }

  function ensureOffersTask() {
    const current = store.task(offersTaskId);
    const ref = offers.configurationRef;
    const spec: TaskSpec = { title: '免费模型活动', kind: 'automation', timezone, modelBudget: 0,
      steps: [{ id: 'review', kind: 'deterministic', capability: 'offers-catalog@1' }], settings: { offerConfigurationRef: ref } };
    if (!current) control.createTask(offersTaskId, spec);
    else if (control.taskRevision(offersTaskId, current.revision).settings?.offerConfigurationRef !== ref) {
      control.changeTask(offersTaskId, current.revision, spec);
    }
  }

  try {
    store.transaction(() => {
      readings.migrate();
      if (localCatalogId) readings.saveWechatAccount(khazixAccount);
    });
    await kernel.enable([feedPlugin(options.collect ?? (request => runFeedCli(request))), ...localTasks.plugins]);
    for (const task of store.tasks()) {
      if (task.enabled && isRetiredTask(task.id)) control.setEnabled(task.id, false);
    }
    ensureTask(readingTaskId, '阅读收藏');
    ensureTask(feedCheckTaskId, '采集能力检查');
    ensureTask(dreamTaskId, '阅读记忆整理', 'dream-review@1');
    ensureTask(channelDemoTaskId, '手机渠道演示', 'channel-demo@1');
    briefings = sqliteBriefings(store.db, work => store.transaction(work));
    channels = sqliteChannels(store.db, work => store.transaction(work));
    development = sqliteStudioDevelopment(store.db, work => store.transaction(work));
    budget = createBudgetLedger(store.db, work => store.transaction(work));
    const connections = [options.studioModel, options.offerModel?.connection, options.dreamModel?.connection,
      options.agentModel?.connection, ...profiles.map(profile => profile.connection)].filter(connection => connection !== undefined);
    if (new Set(connections.map(connection => connection.budgetId)).size !== connections.length) {
      throw new DomainError('CONFLICT', '模型配置的预算编号重复');
    }
    for (const profile of connections) budget.ensure(profile.budgetId, profile.authorizedTotalUnits);
    offers = composeOffers({ control, store: briefings, config: options.offers, model: options.offerModel, budget, now,
      delivery: deliverOffers, onError: errorHandler, permitsProbe: () => Boolean(options.offerModel &&
        selectConnection(policies.read(offerProbeTaskId), [options.offerModel], defaultProvider)) });
    ensureOffersTask();
    ensureStudioTask();
    ensureModelTask(offerProbeTaskId, '免费活动 API 核验', 'offer-model@1', offers.modelRef && offers.profileId ? {
      harness: 'direct', configurationHash: offers.modelRef, profile: offers.profileId,
    } : undefined);
    const versionedMemory = memoryRevisions(sqliteMemoryStore(store.db, work => store.transaction(work), memoryRetriever), at);
    memory = localMemory(versionedMemory, id => Boolean(store.task(id)), localPrincipal);
    context = contextRevisions(createSqliteContextStore(store.db, work => store.transaction(work)),
      id => Boolean(store.task(id)) && !isRetiredTask(id), localPrincipal, at);
    agents = composeAgentTasks({ filename: options.filename, configs: agentProfiles, policy: policies.read, defaultProvider, control, budget, context,
      runs: sqliteAgentRuns(store.db) });
    dream = composeDreaming({ control, listTasks: () => store.tasks(), hasTask: id => Boolean(store.task(id)),
      store: sqliteDream(store.db, work => store.transaction(work)), memory: versionedMemory, context, budget,
      profiles: dreamProfiles, policy: policies.read, defaultProvider,
      readingDailyHour: options.dreamHour, readingAutoMerge: options.dreamAutoMerge, now, onError: errorHandler });
    studio = createStudioSessions(createSqliteStudioStore(store.db, work => store.transaction(work)), () => {
      const task = control.task(readingTaskId);
      const visible: StudioTarget[] = [{ taskId: task.id, baseRevision: task.revision, title: '阅读收藏', enabled: task.enabled }];
      for (const id of automationIds) {
        const task = control.task(id);
        const spec = control.taskRevision(id, task.revision);
        visible.push({ taskId: id, baseRevision: task.revision, title: spec.title, timezone: spec.timezone,
          kind: 'automation', enabled: task.enabled });
      }
      return visible;
    }, at, () => Boolean(studioChoice()?.chat.configured()), newTaskAvailable);
    const lockDigest = options.lockDigest ?? createHash('sha256').update(await readFile('package-lock.json')).digest('hex');
    releases = createReadingReleases(createSqliteStudioReleaseStore(store.db, work => store.transaction(work)),
      studio, control, readingEvaluator(chooseEdition, lockDigest), at, isolated?.compatible);
    const automation = automationReleases(createSqliteStudioReleaseStore<StudioAutomationCandidate>(store.db, work => store.transaction(work), 'automation'),
      studio, { current: id => store.task(id), taskRevision: control.taskRevision.bind(control),
        createTask: control.createTask.bind(control), changeTask: control.changeTask.bind(control) },
      { isolated: automationSandbox, lockDigest, now: at, principal: localPrincipal, newTaskAvailable,
        evolution: { assertReady: id => evolution.assertReady(id), recordApproval: id => evolution.recordApproval(id) } });
    evolution = composeEvolution(store, control, automation, automationSandbox, at);
    studioAutomation = { ...automation, approve(id, input) {
      const release = automation.approve(id, input);
      automationIds.add(release.taskId);
      return release;
    } };
    if (localTasks.entries.length) control.registerLocalTasks(localTasks.entries);
    for (const task of store.tasks()) {
      if (reservedTask(task.id)) continue;
      const spec = control.taskRevision(task.id, task.revision);
      if (localTaskBinding(spec)) registeredTaskIds.add(task.id);
      else if (spec.settings?.[automationSettingKey] !== undefined) automationIds.add(task.id);
      else if (spec.kind === 'agent' && spec.settings?.[agentSettingKey] !== undefined) agentIds.add(task.id);
    }
    for (const rule of options.evolutionRules ?? []) {
      if (!automationIds.has(rule.taskId)) throw new DomainError('DENIED', '进化规则需要已发布的工坊自动化任务');
    }
    for (const rule of options.evolutionRules ?? []) evolution.registerRule(rule, { preserveActivation: true });
  } catch (error) {
    try {
      await kernel.close();
    } finally {
      store.close();
    }
    throw error;
  }

  function observe(runId: string) {
    const observer = options.observer;
    if (!observer) return;
    for (const event of control.events(runId, observerCursors.get(runId) ?? 0)) {
      observerCursors.set(runId, event.seq);
      void Promise.resolve().then(() => observer(event)).catch(() => { observerFailures++; });
    }
  }

  async function assessCandidate(sessionId: string, input: unknown) {
    const policy = parse(readingEditionPolicySchema, input);
    const target = studio.session(sessionId).target;
    const task = control.task(target.taskId);
    if (target.taskId !== readingTaskId || task.revision !== target.baseRevision) {
      throw new DomainError('CONFLICT', '工坊任务修订已变化');
    }
    return { policy, isolation: await isolated?.prepare(policy) };
  }

  async function prepareCandidate(sessionId: string, input: unknown) {
    const { policy, isolation } = await assessCandidate(sessionId, input);
    return releases.prepare(sessionId, policy, undefined, isolation);
  }

  function validateStudioTarget(job: Pick<StudioDevelopmentJob, 'taskId' | 'baseRevision' | 'kind'>) {
    if (job.kind === 'automation' && !automationSandbox) {
      throw new DomainError('DENIED', '工坊自动化需要已验证的 Windows 隔离环境');
    }
    if (job.baseRevision === 0 ? !newTaskAvailable(job.taskId) : store.task(job.taskId)?.revision !== job.baseRevision) {
      throw new DomainError('CONFLICT', '任务修订已变化');
    }
  }

  function delivery(run: Run, text: string) {
    const requested = channels.route(run.id);
    const route = requested ?? (run.logicalSlot && options.scheduleChannel
      ? channels.latestRoute(options.scheduleChannel, localPrincipal) : undefined);
    if (route) {
      const id = randomUUID();
      const payload: ChannelDeliveryPayload = { route, text: `${text}\n收件确认：收到 ${id}`, deliveryClass: requested ? 'reply' : 'proactive' };
      return { id, payload };
    }
    return undefined;
  }

  function deliverOffers(run: Run, issue: OfferIssue, selected: ReadonlySet<string>) {
    const entries = issue.items.flatMap((item, index) => selected.has(item.itemKey) ? [{ item, position: index + 1 }] : []);
    const list = entries.slice(0, 8).map(({ item, position }) => `${position}. ${item.title.slice(0, 160)}`);
    return delivery(run, [`免费模型活动 ${issue.issueDate} · ${entries.length} 条`, ...list,
      `运行编号 ${run.id}`, ...(entries[0] ? [`条目反馈：反馈 ${issue.id} ${entries[0].position} 值得`] : [])].join('\n'));
  }

  async function execute(id: string) {
    const { run, lease: started } = control.claim(id, worker);
    let lease = started;
    let binding: ReturnType<Kernel['bind']> | undefined;
    try {
      if (offers.isWorker(run.taskId)) {
        await offers.execute(run, lease);
        return;
      }
      if (dream.isWorker(run.taskId)) {
        await dream.execute(run, lease);
        return;
      }
      if (run.taskId === studioTaskId) {
        const frozen = development.get(run.id);
        const choice = frozen && studioChoice(frozen.configurationHash);
        await runStudioDevelopment(run, lease, { filename: options.filename, control, jobs: development, budget,
          releases, assess: assessCandidate, context, automation: studioAutomation, validateTarget: validateStudioTarget,
          model: choice?.model, chat: choice?.chat, configurationHash: choice?.hash });
        return;
      }
      if (run.taskId === channelDemoTaskId) {
        if (run.checkpoint) {
          const code = run.checkpoint.startsWith('demo:') ? run.checkpoint.slice(5) : '';
          const interaction = store.interaction(code);
          if (!interaction?.response) throw new DomainError('CONFLICT', '找不到手机渠道演示回复');
          control.report(lease, { kind: 'succeeded', data: { code, answer: interaction.response.value, modelCalls: 0 } },
            undefined, delivery(run, `演示已完成。核对短码 ${code}。答复 ${String(interaction.response.value)}。`));
        } else {
          const code = `Q${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
          control.report(lease, { kind: 'wait', interactionId: code, principal: run.principal ?? localPrincipal,
            expiresAt: new Date(now() + 86_400_000).toISOString(), continuation: `demo:${code}`, prompt: `核对 ${code}`,
            input: { kind: 'single', options: [{ id: '继续', label: '继续' }, { id: '稍后', label: '稍后' }] } },
          undefined, delivery(run, `已启动 DoSelf 演示。回复 ${code} 继续，或回复 ${code} 稍后。运行编号 ${run.id}。`));
        }
        return;
      }
      if (registeredTaskIds.has(run.taskId)) {
        await runLocalTask(control, kernel, run, lease, localTasks.loaded.get(run.taskId));
        return;
      }
      if (agentIds.has(run.taskId)) {
        await agents.execute(run, lease);
        return;
      }
      if (automationIds.has(run.taskId)) {
        const binding = parse(automationBindingSchema, run.bindings.settings?.[automationSettingKey]);
        if (!automationSandbox || binding.withdrawn) throw new DomainError('DENIED', '该自动化需要已验证的 Windows 隔离环境');
        const steps = run.bindings.steps.map(step => step.capability);
        lease = control.report(lease, { kind: 'event', type: 'sandbox.started',
          data: { phase: 'execution', candidateHash: binding.candidateHash, capabilities: steps } }).lease;
        const produced = await automationSandbox.execute(binding);
        const heartbeat = control.heartbeat(lease);
        lease = heartbeat.lease;
        if (heartbeat.cancelRequested) { control.report(lease, { kind: 'cancelled' }); return; }
        if (heartbeat.pauseRequested) { control.report(lease, { kind: 'checkpoint', checkpoint: 'automation:restart' }); return; }
        lease = control.report(lease, { kind: 'event', type: 'sandbox.completed', evidenceRef: produced.ref,
          data: { phase: 'execution', exitCode: 0, capabilities: steps, itemCount: produced.items.length } }).lease;
        control.report(lease, { kind: 'succeeded', data: { result: produced.items, modelCalls: 0 } });
        return;
      }
      const checking = run.taskId === feedCheckTaskId;
      const selectedSources = checking ? remoteSources.slice(0, 1) : sources;
      const refs = run.bindings.steps.map(step => step.capability);
      binding = kernel.bind(refs);
      const calls = binding;
      lease = control.report(lease, { kind: 'event', type: 'tool.started',
        data: { capabilityId: feedCapability, versions: calls.versions,
          entry: 'python plugins/reading/feed_cli.py', sources: selectedSources.filter(source => source.id !== localCatalogId).map(source => source.url) } }).lease;
      const snapshots = await Promise.all(selectedSources.map(async source => {
        if (source.id === localCatalogId) {
          const hash = createHash('sha256').update(JSON.stringify(wechatCatalog)).digest('hex');
          return { source, result: { status: 'catalog', items: wechatCatalog, httpStatus: null,
            exitCode: null, hash, error: null } } satisfies FeedSnapshot;
        }
        const request = checking ? { url: source.url, originalLinks: source.originalLinks } : readings.request(source);
        const result = feedResultSchema.parse(await calls.call(feedCapability, request));
        if (result.status === 'not_modified' && !request.etag && !request.lastModified) {
          return { source, result: { ...result, status: 'failed' as const, error: 'UNEXPECTED_NOT_MODIFIED' } };
        }
        return { source, result };
      }));
      const heartbeat = control.heartbeat(lease);
      lease = heartbeat.lease;
      if (heartbeat.cancelRequested) {
        control.report(lease, { kind: 'cancelled' });
        return;
      }
      for (const { source, result } of snapshots) {
        lease = control.report(lease, { kind: 'event', type: result.status === 'catalog' ? 'catalog.loaded' : 'tool.exited',
          data: { capabilityId: feedCapability, sourceId: source.id, source: source.url,
            exitCode: result.exitCode, status: result.status, httpStatus: result.httpStatus, hash: result.hash,
            error: result.error, items: result.items.length } }).lease;
      }
      const data = { modelCalls: 0 };
      const outcome = snapshots.every(snapshot => snapshot.result.status === 'failed')
        ? { kind: 'failed', code: 'TRANSIENT', retryable: false, data }
        : { kind: 'succeeded', data };
      const createdAt = at();
      let order: ReadingOrderEvidence | undefined;
      const activated = run.bindings.settings?.[readingIsolationKey];
      if (!checking && outcome.kind === 'succeeded' && activated !== undefined) {
        if (!isolated) throw new DomainError('DENIED', '该阅读版本需要已确认的 Windows 隔离运行时');
        const { policy, input } = readings.previewOrder(run, snapshots, createdAt);
        order = await isolated.execute(parse(readingIsolationSchema, activated), policy, input);
        const current = control.heartbeat(lease);
        lease = current.lease;
        if (current.cancelRequested) {
          control.report(lease, { kind: 'cancelled' });
          return;
        }
        lease = control.report(lease, { kind: 'event', type: 'sandbox.completed', origin: 'process', evidenceRef: order.ref,
          data: { phase: 'execution', exitCode: 0, count: order.selected.length } }).lease;
      }
      control.report(lease, outcome, checking ? undefined : current => readings.complete(current, snapshots, createdAt, order),
        outcome.kind === 'succeeded' && !checking ? delivery(run, `阅读收藏已更新。运行编号 ${run.id}。`) : undefined);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'STALE_LEASE') return;
      const heartbeat = control.heartbeat(lease);
      if (heartbeat.cancelRequested) control.report(heartbeat.lease, { kind: 'cancelled' });
      else control.report(heartbeat.lease, { kind: 'failed', code: error instanceof DomainError ? error.code : 'TRANSIENT',
        retryable: false, data: { modelCalls: 0 } });
      errorHandler(error);
    } finally {
      try {
        await binding?.release();
      } finally {
        observe(id);
      }
    }
  }

  function drain() {
    if (closed) return;
    try {
      for (const run of control.recover()) observe(run.id);
      drainChannels();
      for (const taskId of [...taskIds, ...dream.taskIds(), ...registeredTaskIds, ...automationIds, ...agentIds]) {
        if (inFlight.has(taskId)) continue;
        const runs = control.runs(taskId);
        if (runs.some(run => run.state === 'running')) continue;
        const next = runs.filter(run => run.state === 'queued' && (run.retryAt ?? 0) <= now())
          .sort((first, second) => first.createdAt.localeCompare(second.createdAt))[0];
        if (!next) continue;
        const execution = execute(next.id).catch(errorHandler).finally(() => {
          inFlight.delete(taskId);
          drain();
        });
        inFlight.set(taskId, execution);
      }
    } catch (error) {
      errorHandler(error);
    }
  }

  function drainChannels() {
    for (const item of store.deliveries('sending')) {
      if ((item.claimedUntil ?? Number.POSITIVE_INFINITY) <= now()) {
        const changed = control.expireDeliveryAttempt(item.id);
        if (changed) observe(changed.runId);
      }
    }
    for (const command of channels.pending()) {
      if (!channels.enabled(command.inbound.channel)) continue;
      try {
        const result = dispatchChannel(command, {
          route: routeForRun, start: request => control.startRun(request), getRun: id => control.run(id),
          interactions: principal => control.interactions(principal), reply: answer => control.reply(answer),
          quotedRun(receipt, route) {
            const entry = store.deliveryByReceipt(receipt);
            const payload = channelDeliverySchema.safeParse(entry?.payload);
            if (entry && payload.success && sameRoute(payload.data.route, route)) return entry.runId;
            return undefined;
          },
          confirmDelivery(id, route, responseRef) {
            const entry = store.delivery(id);
            const payload = channelDeliverySchema.safeParse(entry?.payload);
            if (!entry || !payload.success || !sameRoute(payload.data.route, route)) throw new DomainError('DENIED', '找不到本会话的投递');
            return control.recordDeliveryVisibility(id, responseRef).runId;
          },
          artifactRun: id => briefings.get(id)?.runId,
          itemKey(artifactId, item) {
            const issue = briefings.get(artifactId);
            return /^\d+$/.test(item) ? issue?.items[Number(item) - 1]?.itemKey
              : issue?.items.find(entry => entry.itemKey === item)?.itemKey;
          },
          feedback: entry => { port.briefings.feedback(entry); },
        });
        if (result.notify && result.runId) {
          const { channel, account, conversation, principal } = command.inbound;
          const payload: ChannelDeliveryPayload = { route: { channel, account, conversation, principal }, text: result.detail, deliveryClass: 'reply' };
          const id = `notify-${command.id.slice(0, 32)}`;
          if (!store.delivery(id)) control.queueDelivery(result.runId, id, payload);
        }
        channels.finish({ ...command, runId: result.runId, detail: result.detail, state: 'handled' });
        if (result.runId) observe(result.runId);
      } catch (error) {
        if (!(error instanceof DomainError) || error.retryable) throw error;
        channels.finish({ ...command, state: 'rejected', detail: error.sanitizedMessage });
      }
    }
  }

  function sameRoute(first: ChannelRoute, second: ChannelRoute) {
    return first.channel === second.channel && first.account === second.account &&
      first.conversation === second.conversation && first.principal === second.principal;
  }

  function routeForRun(id: string): ChannelRoute | undefined {
    for (let cursor: string | undefined = id; cursor; cursor = store.run(cursor)?.parentRunId) {
      const explicit = channels.route(cursor);
      if (explicit) return explicit;
      for (const entry of store.deliveriesForRun(cursor)) {
        const payload = channelDeliverySchema.safeParse(entry.payload);
        if (payload.success) return payload.data.route;
      }
    }
    return undefined;
  }

  function remindersTick() {
    store.transaction(() => readings.remind(now()));
  }

  function startOffers(key: string, slot?: string) {
    const result = control.startRun({ taskId: offersTaskId, triggerId: slot ? 'schedule' : 'web',
      principal: localPrincipal, cause: slot ? 'schedule' : 'manual', idempotencyKey: key, logicalSlot: slot, hop: 0 });
    drain();
    if (result.disposition !== 'duplicate') observe(result.run.id);
    return result;
  }

  function scheduleOffers() {
    const through = now();
    const hour = options.briefingHour;
    if (hour !== undefined && control.task(offersTaskId).enabled) {
      const slots = dailySlots({ hour, minute: 0, timezone, from: schedulerCursor, to: through, policy: 'latest', limit: 1 });
      for (const slot of slots) startOffers(`offers-${slot}`, slot);
    }
    schedulerCursor = through;
  }

  function startModule(id: string, key: string, triggerId: string, cause: string, slot?: string) {
    const owner = localTasks.loaded.get(id);
    if (!owner) throw new DomainError('DENIED', '任务模块未装载');
    const result = control.startRun({ taskId: id, triggerId, principal: localPrincipal, cause, idempotencyKey: key, logicalSlot: slot, hop: 0 },
      run => { requireLocalBinding(run.bindings, owner); context.pin(id, run.id); }, { defaultTimeoutMs: localTaskTimeoutMs });
    drain();
    if (result.disposition !== 'duplicate') observe(result.run.id);
    return result;
  }

  function moduleSlot(taskId: string, from: number, to: number) {
    const task = store.task(taskId);
    const owner = localTasks.loaded.get(taskId);
    if (!task?.enabled || !owner) return undefined;
    const spec = control.taskRevision(taskId, task.revision);
    const { daily } = requireLocalBinding(spec, owner);
    if (!daily) return undefined;
    const [slot] = dailySlots({ ...daily, timezone: spec.timezone, from, to, policy: 'latest', limit: 1 });
    return slot && { taskId, slot, revision: task.revision, title: spec.title, timezone: spec.timezone };
  }

  function scheduleModules() {
    const through = now();
    for (const taskId of localTasks.loaded.keys()) {
      const due = moduleSlot(taskId, moduleSchedulerCursor, through);
      if (due) startModule(taskId, due.slot, `schedule-local:${taskId}`, 'schedule', due.slot);
    }
    moduleSchedulerCursor = through;
  }

  function startDream(key: string, scope?: string, slot?: string) {
    const result = dream.start(key, scope, slot);
    drain();
    if (result.disposition !== 'duplicate') observe(result.run.id);
    return result;
  }

  function scheduleDream() {
    const through = now();
    for (const { scope, slot } of dream.due(dreamCursor, through)) startDream(`dream-${slot}`, scope, slot);
    dreamCursor = through;
  }

  function taskSummary(id: string, recent = control.runs(id).slice(0, 8)) {
    const task = control.task(id);
    const spec = control.taskRevision(id, task.revision);
    const frozen = localTaskBinding(spec);
    const loaded = localTasks.loaded.get(id);
    const module = frozen && { moduleLoaded: loaded?.pluginId === frozen.pluginId && loaded?.version === frozen.version };
    const automated = automationBindingSchema.safeParse(spec.settings?.[automationSettingKey]).data;
    const isolation = automated && { isolationReady: Boolean(automationSandbox?.compatible(automated)) };
    const execution = agentIds.has(id) ? agents.resolveExecution(id, spec) : undefined;
    const agent = agentIds.has(id) && { agent: execution ? { ready: true, harness: execution.harness,
      provider: execution.provider, model: execution.model } : { ready: false } };
    return { task, spec, recent, daily: frozen?.daily, ...module, ...isolation, ...agent };
  }

  function ownsRun(run: Run) {
    return run.principal === localPrincipal || (run.principal === undefined && [readingTaskId, feedCheckTaskId].includes(run.taskId));
  }

  function recordedRun(id: string): Run {
    const run = control.run(id);
    if (!ownsRun(run)) throw new DomainError('NOT_FOUND', 'Run not found');
    return run;
  }

  const port: ReadingHttpPort = {
    dshWeb,
    modelPolicies: {
      providers: () => modelProviderSchema.options.map(provider => {
        const connections = [options.studioModel, options.agentModel?.connection, options.dreamModel?.connection,
          options.offerModel?.connection, ...profiles.map(profile => profile.connection)]
          .filter(item => item && providerFor(item) === provider);
        return { provider, models: [...new Set(connections.map(item => item!.model))],
          credentialReady: connections.some(item => Boolean(process.env[item!.credentialEnv])) };
      }),
      read(id) { control.task(id); return policies.read(id); },
      update: policies.update,
    },
    async overview() {
      const installed = await inspectDshInstallation();
      const instant = now();
      const runs = store.runs().filter(run => ownsRun(run) && !isRetiredTask(run.taskId));
      const summarize = ({ id, taskId, revision, state, createdAt, bindings }: Run): OverviewRun =>
        ({ id, taskId, revision, state, createdAt, title: bindings.title });
      const latest = new Map<string, OverviewRun>();
      for (const run of runs) if (!latest.has(run.taskId)) latest.set(run.taskId, summarize(run));
      const summaries = store.tasks().filter(task => !isRetiredTask(task.id)).map(task => taskSummary(task.id, []));
      const availableStudio = studioChoice();
      const studioHarness = (availableStudio ?? selectConnection(policies.read(studioTaskId), studioChoices, defaultProvider))?.model.harness;
      const tasks = summaries.map(({ task, spec, moduleLoaded, isolationReady, agent }): OverviewTask => ({
        id: task.id, title: spec.title, kind: spec.kind, revision: task.revision, latest: latest.get(task.id),
        readiness: !task.enabled ? 'disabled' : moduleLoaded === false ? 'module-unavailable' : isolationReady === false
          ? 'isolation-unavailable' : (agent?.ready === false || (task.id === studioTaskId && !availableStudio) ||
            (task.id === offerProbeTaskId && !offers.ready())) ? 'model-unconfigured' : 'enabled',
      }));
      const usesDsh = summaries.some(({ task, spec, agent }) => {
        const binding = agentSettingsSchema.safeParse(spec.settings?.[agentSettingKey]).data;
        return agent && binding && agentProfiles.some(settings => settings.authorizedTaskIds.includes(task.id) &&
          (binding.harness ?? settings.defaultHarness) === 'dsh');
      });
      const modelConnections = [
        ...studioChoices.map(item => ['工坊', item.connection] as const),
        ...agentProfiles.map(item => ['普通 Agent', item.connection] as const),
        ...dreamProfiles.map(item => ['记忆整理', item.connection] as const), ['免费活动核验', options.offerModel?.connection] as const,
      ];
      const providerStatus = (provider: ModelProvider) => {
        const current = modelConnections.filter(([, model]) => model && providerFor(model) === provider);
        return { configuredFor: [...new Set(current.map(([name]) => name))],
          credentialReady: current.some(([, model]) => model && Boolean(process.env[model.credentialEnv])) };
      };
      const issue = readings.latest();
      return {
        mode: options.preview ? 'preview' : 'local',
        tasks, recent: runs.slice(0, 24).map(summarize),
        active: runs.filter(run => ['queued', 'running', 'waiting_external'].includes(run.state)).length,
        waiting: control.interactions(localPrincipal).filter(item => item.state === 'open' && Date.parse(item.expiresAt) > instant).length,
        failures: runs.filter(run => run.state === 'failed' && Date.parse(run.createdAt) >= instant - 86_400_000).length,
        reading: { articles: issue?.articles.length ?? 0, saved: readings.collection('saved').length,
          later: readings.collection('later').length, updatedAt: issue?.createdAt ?? null },
        channels: channels.runtimes(instant),
        dsh: { availability: installed.availability, version: installed.version,
          selectedFor: [...(studioHarness === 'dsh' ? ['工坊'] : []), ...(usesDsh ? ['普通 Agent'] : [])] },
        agnes: providerStatus('agnes'), deepseek: providerStatus('deepseek'),
      };
    },
    studio,
    releases,
    studioAutomation,
    memory,
    memoryRetriever,
    context: { ...context, snapshots(taskId, runId) {
      recordedRun(runId);
      return context.snapshots(taskId, runId);
    } },
    evolution,
    briefings: {
      list: kind => briefings.list(kind).map(offers.withProbe),
      start(kind: BriefingKind, key) {
        if (kind !== 'offers') throw new DomainError('DENIED', '日报已暂停');
        return startOffers(key);
      },
      feedback: input => briefings.addFeedback(input, at()),
      feedbackFor: briefings.feedbackFor,
      probeReady: offers.ready,
      probe(input) {
        const result = offers.request(input);
        drain();
        return { run: result.run };
      },
    },
    dream: { list: dream.list, settings: dream.settings, configure: dream.configure, start: startDream, decide: dream.decide },
    tasks: {
      list: () => store.tasks().filter(task => !isRetiredTask(task.id)).map(task => taskSummary(task.id)),
      createAgent(input) {
        const request = parse(agentCreateSchema, input);
        if (!newTaskAvailable(request.taskId)) throw new DomainError('CONFLICT', '任务编号已存在或保留');
        control.createTask(request.taskId, agentTaskSpec(request));
        agentIds.add(request.taskId);
        return taskSummary(request.taskId);
      },
      updateAgent(id, input) {
        const request = parse(agentUpdateSchema, input);
        if (!agentIds.has(id)) throw new DomainError('NOT_FOUND', '找不到可编辑的 Agent 任务');
        control.changeTask(id, request.expectedRevision, agentTaskSpec(request));
        return taskSummary(id);
      },
      start(id, key) {
        if (id === readingTaskId) return port.run(key);
        if (id === feedCheckTaskId) return port.checkCapability(feedCapability, key);
        if (id === offersTaskId) return startOffers(key);
        if (dream.isWorker(id)) return startDream(key, dream.taskScope(id));
        if (agentIds.has(id)) {
          const result = control.startRun({ taskId: id, triggerId: `agent-task:${id}`, principal: localPrincipal,
            cause: 'manual', idempotencyKey: key, hop: 0 }, run => { agents.pin(run); context.pin(id, run.id); },
          { defaultTimeoutMs: 60_000 });
          drain();
          if (result.disposition !== 'duplicate') observe(result.run.id);
          return result;
        }
        if (automationIds.has(id)) {
          const result = control.startRun({ taskId: id, triggerId: `automation:${id}`, principal: localPrincipal,
            cause: 'manual', idempotencyKey: key, hop: 0 }, run => {
            const binding = parse(automationBindingSchema, run.bindings.settings?.[automationSettingKey]);
            if (binding.withdrawn || !automationSandbox?.compatible(binding)) {
              throw new DomainError('DENIED', '该自动化需要已验证的 Windows 隔离环境');
            }
            context.pin(id, run.id);
          }, { defaultTimeoutMs: localTaskTimeoutMs });
          drain();
          if (result.disposition !== 'duplicate') observe(result.run.id);
          return result;
        }
        if (registeredTaskIds.has(id)) {
          return startModule(id, key, `local-task:${id}`, 'manual');
        }
        throw new DomainError('DENIED', isRetiredTask(id) ? '该任务已停用' : '请从该任务的专用入口运行');
      },
      setEnabled(id, enabled) {
        if (isRetiredTask(id)) throw new DomainError('DENIED', '该任务已停用');
        if (enabled && automationIds.has(id) && automationBindingSchema.parse(
          control.taskRevision(id, control.task(id).revision).settings?.[automationSettingKey]).withdrawn) {
          throw new DomainError('DENIED', '该任务已撤回，需要先在工坊批准发布');
        }
        control.setEnabled(id, enabled);
        return taskSummary(id);
      },
    },
    planner: {
      list(ids) {
        const through = now();
        return ids.flatMap(id => {
          const due = moduleSlot(id, through - 86_400_000, through);
          return due ? [due] : [];
        });
      },
      start(plannerId, id, request) {
        const due = port.planner.list([id])[0];
        if (!due || due.slot !== request.slot || due.revision !== request.expectedRevision) {
          throw new DomainError('CONFLICT', '定时时槽或任务修订已发生变化');
        }
        const { run: { id: runId, taskId, revision, state, logicalSlot }, disposition } =
          startModule(id, request.requestId, `planner:${plannerId}:${id}`, 'planner', due.slot);
        return { run: { id: runId, taskId, revision, state, logicalSlot }, disposition };
      },
    },
    development: {
      prepareCandidate,
      async develop(sessionId, request) {
        const choice = studioChoice();
        if (!choice?.chat.configured()) throw new DomainError('DENIED', '工坊所选模型未配置');
        const session = studio.session(sessionId);
        if (request.taskId !== session.target.taskId || request.baseRevision !== session.target.baseRevision) {
          throw new DomainError('CONFLICT', '工坊任务或修订不匹配');
        }
        validateStudioTarget(session.target);
        if (!session.messages.length) throw new DomainError('INVALID_INPUT', '先保存至少一条修改请求');
        ensureStudioTask(choice);
        const idempotencyKey = createHash('sha256').update(JSON.stringify([sessionId, request.requestId])).digest('hex');
        const result = control.startRun({ taskId: studioTaskId, triggerId: 'studio', principal: localPrincipal,
          cause: 'manual', idempotencyKey, hop: 0 }, current => {
          if (request.baseRevision) context.pin(request.taskId, current.id);
          development.save(current.id, {
            sessionId, taskId: request.taskId, baseRevision: request.baseRevision, configurationHash: choice.hash,
            modelPolicyRevision: policies.read(studioTaskId).revision,
            kind: session.target.kind, messages: session.messages.map(({ id, text }) => ({ id, text })),
          });
        });
        drain();
        return { run: result.run };
      },
    },
    channels: {
      receive(channel, input, sessionRef) {
        if (input.channel !== channel || input.principal !== localPrincipal || !channels.enabled(channel)) {
          throw new DomainError('DENIED', '渠道禁用或身份不匹配');
        }
        if (sessionRef) channels.requireRuntime(channel, input.account, sessionRef, now(), input.conversation, input.principal);
        return channels.receive(input, at());
      },
      claimDelivery(channel: ChannelName, account, sessionRef) {
        if (!channels.enabled(channel)) return undefined;
        const active = sessionRef && channels.requireRuntime(channel, account, sessionRef, now());
        if (active && active.state !== 'ready') return undefined;
        for (const item of store.deliveries('pending')) {
          const payload = channelDeliverySchema.safeParse(item.payload);
          if (!payload.success || payload.data.route.channel !== channel || payload.data.route.account !== account || (item.retryAt ?? 0) > now()) continue;
          if (active && !sameRoute(active.route, payload.data.route)) continue;
          if (isRetiredTask(control.run(item.runId).taskId)) continue;
          try {
            const claimed = control.claimDeliveryAttempt(item.id);
            observe(claimed.runId);
            return claimed;
          }
          catch (error) { if (!(error instanceof DomainError && error.code === 'CONFLICT')) throw error; }
        }
        return undefined;
      },
      settleDelivery(channel, id, request) {
        const item = store.delivery(id);
        const payload = channelDeliverySchema.safeParse(item?.payload);
        if (!payload.success || payload.data.route.channel !== channel || payload.data.route.account !== request.account) {
          throw new DomainError('NOT_FOUND', '投递不存在');
        }
        const settled = control.settleDeliveryAttempt(id, request.claimRef, request.result);
        observe(settled.runId);
        return settled;
      },
      reportRuntime(channel, report) {
        if (channel !== report.route.channel || report.route.principal !== localPrincipal) throw new DomainError('DENIED', '渠道身份不匹配');
        return channels.reportRuntime(report, now());
      },
      setEnabled: channels.setEnabled,
      status() {
        return { commands: channels.recent().map(({ inbound, ...entry }) => ({ ...entry, channel: inbound.channel })),
          deliveries: store.deliveries().flatMap(({ payload, claimRef: _, settlementRef: __, ...entry }) => {
            const check = channelDeliverySchema.safeParse(payload);
            return check.success ? [{ ...entry, channel: check.data.route.channel, deliveryClass: check.data.deliveryClass ?? 'reply' }] : [];
          }), runtimes: channels.runtimes(now()) };
      },
    },
    interactions() {
      return control.interactions(localPrincipal).map(value => ({
        id: value.id, runId: value.runId, expiresAt: value.expiresAt,
        state: value.state, choices: value.choices, prompt: value.prompt, input: value.input, target: value.target,
      }));
    },
    respond(id, input) {
      const result = control.reply({ ...input, interactionId: id, principal: localPrincipal });
      if (!result.duplicate) observe(result.runId);
      drain();
      return result;
    },
    view() {
      remindersTick();
      return { task: control.task(readingTaskId), runs: control.runs(readingTaskId).slice(0, 24),
        latest: readings.latest(), sources: readings.sourceStatuses(sources), saved: readings.collection('saved'),
        later: readings.collection('later'), sections, manualWechat: sections.includes('wechat') ? readings.manualWechat() : [],
        reminders: readings.reminders() };
    },
    run(idempotencyKey) {
      const result = control.startRun({ taskId: readingTaskId, triggerId: 'web', principal: localPrincipal,
        cause: 'manual', idempotencyKey, hop: 0 }, run => { context.pin(readingTaskId, run.id); });
      drain();
      if (result.disposition !== 'duplicate') observe(result.run.id);
      return result;
    },
    evidence(id) {
      const run = recordedRun(id);
      const isCollection = run.taskId === newsTaskId || run.taskId.startsWith('rss-');
      const collection = isCollection && briefings.newsCollection(id);
      const editorRunId = collection && collection.configurationHash ? briefings.editorRun(id) : undefined;
      return { run, events: control.events(id), edition: readings.edition(id), observerFailures,
        ...(agentIds.has(run.taskId) && { agent: agents.evidence(run) }),
        ...((run.state === 'succeeded' || run.state === 'failed') && run.principal === localPrincipal && {
          feedback: evolution.feedback(run.id) ?? null,
        }),
        briefing: briefings.forRun(id), ...(collection && { newsSources: collection.sources,
          ...(collection.configurationHash && { newsEditorial: { runId: editorRunId } }) }) };
    },
    saveFeedback(id, input) {
      return evolution.saveFeedback(recordedRun(id), input);
    },
    cancel(id, input) {
      recordedRun(id);
      const run = control.command({ ...input, runId: id, action: 'cancel', reason: 'user_cancelled' });
      observe(id);
      drain();
      return run;
    },
    events(id, cursor) {
      return { run: recordedRun(id), events: control.events(id, cursor) };
    },
    capabilities(kind, query) {
      const needle = query?.trim().toLowerCase() ?? '';
      const check = control.runs(feedCheckTaskId)[0];
      let lastUsed: CapabilityEntry['lastUsed'];
      for (const run of control.runs(readingTaskId)) {
        const event = control.events(run.id).find(event => event.type === 'tool.exited' && event.data.capabilityId === feedCapability);
        if (event) {
          lastUsed = { runId: run.id, at: event.at };
          break;
        }
      }
      return capabilityDirectory.filter(entry => (!kind || entry.kind === kind) &&
        [entry.id, entry.name, entry.description].some(value => value.toLowerCase().includes(needle)))
        .map(entry => entry.id === feedCapability ? {
          ...entry, lastCheck: check && { runId: check.id, state: check.state }, lastUsed,
        } : entry);
    },
    checkCapability(id, idempotencyKey) {
      const entry = capabilityDirectory.find(candidate => candidate.id === id);
      if (!entry) throw new DomainError('NOT_FOUND', '能力不存在');
      if (!entry.canCheck || !remoteSources.length) throw new DomainError('DENIED', '此能力没有可执行的检查入口');
      const result = control.startRun({ taskId: feedCheckTaskId, triggerId: 'capability-check', principal: localPrincipal,
        cause: 'manual', idempotencyKey, hop: 0 });
      drain();
      if (result.disposition !== 'duplicate') observe(result.run.id);
      return result;
    },
    update(action) {
      store.transaction(() => readings.update(action, at()));
    },
    add(url: string, title?: string, section?: ReadingSection) {
      store.transaction(() => readings.add(url, at(), title, section));
    },
    searchWechat(query) {
      return searchWechatAccounts(readings.wechatAccounts(), query);
    },
    async importWechat(input) {
      const articleUrl = wechatOriginal(input.url);
      if (!articleUrl) throw new DomainError('INVALID_INPUT', '请粘贴微信公众号文章原文的 HTTPS 链接');
      const known = publicWechatDirectory.find(account => account.articleUrl === articleUrl);
      const previous = readings.wechatAccounts().find(account => account.articleUrl === articleUrl);
      const verified = known ?? previous ?? (!input.name ? await readWechatArticle(articleUrl) : undefined);
      if (!verified && !input.name) throw new DomainError('INVALID_INPUT', '暂未读到公众号名称，请填写名称后导入');
      const name = verified?.name ?? input.name!;
      const id = verified?.id ?? 'manual-' + createHash('sha256').update(name.normalize('NFKC').toLowerCase()).digest('hex').slice(0, 24);
      const articleTitle = input.title || verified?.articleTitle;
      return store.transaction(() => {
        const accounts = readings.wechatAccounts();
        const old = accounts.find(account => account.articleUrl === articleUrl || account.id === id);
        const account = old ?? { id, name, articleUrl, articleTitle, verified: verified?.verified ?? false, imported: true };
        if (!old) readings.saveWechatAccount(account);
        const articleId = readings.add(articleUrl, at(), articleTitle, 'wechat', account.name);
        readings.associateWechatArticle(articleId, account.id);
        return account;
      });
    },
  };

  return {
    ...port,
    start() {
      remindersTick();
      scheduleOffers();
      scheduleDream();
      scheduleModules();
      drain();
      timer ??= setInterval(() => {
        drain();
        try {
          remindersTick();
          scheduleOffers();
          scheduleDream();
          scheduleModules();
        } catch (error) {
          errorHandler(error);
        }
      }, 2_000);
    },
    tick: remindersTick,
    async idle() {
      while (inFlight.size) await Promise.all(inFlight.values());
    },
    async close() {
      closed = true;
      clearInterval(timer);
      await dshWeb.close();
      await Promise.all(inFlight.values());
      try {
        await kernel.close();
      } finally {
        store.close();
      }
    },
  };
}
