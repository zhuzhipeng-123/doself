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
import { chooseEdition, defaultSources, feedPlugin, normalizeArticleUrl, sectionForItem, wechatCatalog, wechatCatalogId } from '../../plugins/reading/index.js';
import { capabilityDirectory, feedCheckTaskId } from '../../plugins/capabilities/index.js';
import { createStudioSessions } from '../../plugins/studio/sessions.js';
import { createReadingReleases } from '../../plugins/studio/reading-release.js';
import { readingEvaluator } from '../../plugins/studio/evaluate-reading.js';
import { isolatedReading } from '../../plugins/studio/isolated-reading.js';
import { memoryRevisions } from '../../plugins/memory/revisions.js';
import { localMemory } from '../../plugins/memory/local.js';
import { sqliteMemoryStore } from '../adapters/storage/memory.js';
import type { MemoryHttpPort } from '../contracts/memory.js';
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
import type { DreamModelConfig, OfferModelConfig, StudioModelConfig } from '../adapters/models/openai-chat.js';
import { runStudioDevelopment } from './studio-development.js';
import { composeOffers } from './offers.js';
import { createSqliteStudioStore } from '../adapters/storage/studio.js';
import { createSqliteStudioReleaseStore } from '../adapters/storage/studio-release.js';
import type { Run, TaskSpec } from '../contracts/control.js';
import type { CapabilityEntry } from '../contracts/capabilities.js';
import type { StudioPort, StudioReleasePort } from '../contracts/studio.js';
import { localTaskBinding } from '../contracts/tasks.js';
import type { LocalTaskModule } from '../contracts/tasks.js';
import { localTaskTimeoutMs, prepareLocalTasks, requireLocalBinding, runLocalTask } from './local-tasks.js';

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
  offerModel?: OfferModelConfig;
  sandbox?: CandidateSandbox;
  localTasks?: readonly LocalTaskModule[];
}) {
  const localTasks = prepareLocalTasks(options.localTasks ?? [], reservedTask);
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
  let memory: MemoryHttpPort;
  let briefings: ReturnType<typeof sqliteBriefings>;
  let offers: ReturnType<typeof composeOffers>;
  let dream: ReturnType<typeof composeDreaming>;
  let channels: ReturnType<typeof sqliteChannels>;
  let development: ReturnType<typeof sqliteStudioDevelopment>;
  let budget: ReturnType<typeof createBudgetLedger>;
  const isolated = options.sandbox && isolatedReading(options.sandbox);
  const chat = options.studioModel && openAiChat(options.studioModel);
  const studioConfigurationHash = options.studioModel && createHash('sha256').update(JSON.stringify(options.studioModel)).digest('hex');
  const registeredTaskIds = new Set<string>();
  const timezone = 'Asia/Singapore';
  let schedulerCursor = now() - 86_400_000;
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
    store.transaction(() => readings.migrate());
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
    if (options.studioModel) budget.ensure(options.studioModel.budgetId, options.studioModel.authorizedTotalUnits);
    if (options.offerModel) {
      const profile = options.offerModel.connection;
      if (profile.budgetId === options.studioModel?.budgetId) throw new DomainError('CONFLICT', '工坊和活动核验需要独立预算');
      budget.ensure(profile.budgetId, profile.authorizedTotalUnits);
    }
    if (options.dreamModel) {
      const profile = options.dreamModel.connection;
      if ([options.studioModel?.budgetId, options.offerModel?.connection.budgetId].includes(profile.budgetId)) {
        throw new DomainError('CONFLICT', '记忆整理需要独立模型预算');
      }
      budget.ensure(profile.budgetId, profile.authorizedTotalUnits);
    }
    offers = composeOffers({ control, store: briefings, config: options.offers, model: options.offerModel, budget, now,
      delivery: deliverOffers, onError: errorHandler });
    ensureOffersTask();
    ensureModelTask(studioTaskId, '工坊候选生成', options.studioModel?.harness === 'codex' ? 'codex-policy@1'
      : options.studioModel?.harness === 'dsh' ? 'dsh-policy@1' : 'studio-model@1',
    options.studioModel && studioConfigurationHash && chat ? { harness: options.studioModel.harness,
      configurationHash: studioConfigurationHash, profile: chat.profile.id } : undefined);
    ensureModelTask(offerProbeTaskId, '免费活动 API 核验', 'offer-model@1', offers.modelRef && offers.profileId ? {
      harness: 'direct', configurationHash: offers.modelRef, profile: offers.profileId,
    } : undefined);
    const versionedMemory = memoryRevisions(sqliteMemoryStore(store.db, work => store.transaction(work)), at);
    memory = localMemory(versionedMemory, id => Boolean(store.task(id)), localPrincipal);
    dream = composeDreaming({ control, listTasks: () => store.tasks(), hasTask: id => Boolean(store.task(id)),
      store: sqliteDream(store.db, work => store.transaction(work)), memory: versionedMemory, budget, profile: options.dreamModel,
      readingDailyHour: options.dreamHour, readingAutoMerge: options.dreamAutoMerge, now, onError: errorHandler });
    studio = createStudioSessions(createSqliteStudioStore(store.db, work => store.transaction(work)), () => {
      const task = control.task(readingTaskId);
      return [{ taskId: task.id, baseRevision: task.revision, title: '阅读收藏', enabled: task.enabled }];
    }, at, () => Boolean(chat?.configured()));
    const lockDigest = options.lockDigest ?? createHash('sha256').update(await readFile('package-lock.json')).digest('hex');
    releases = createReadingReleases(createSqliteStudioReleaseStore(store.db, work => store.transaction(work)),
      studio, control, readingEvaluator(chooseEdition, lockDigest), at, isolated?.compatible);
    if (localTasks.entries.length) control.registerLocalTasks(localTasks.entries);
    for (const task of store.tasks()) {
      if (!reservedTask(task.id) && localTaskBinding(control.taskRevision(task.id, task.revision))) registeredTaskIds.add(task.id);
    }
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
        await runStudioDevelopment(run, lease, { filename: options.filename, control, jobs: development, budget,
          releases, assess: assessCandidate, model: options.studioModel, chat, configurationHash: studioConfigurationHash });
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
      for (const taskId of [...taskIds, ...dream.taskIds(), ...registeredTaskIds]) {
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

  function taskSummary(id: string) {
    const task = control.task(id);
    const spec = control.taskRevision(id, task.revision);
    const frozen = localTaskBinding(spec);
    const loaded = localTasks.loaded.get(id);
    const module = frozen && { moduleLoaded: loaded?.pluginId === frozen.pluginId && loaded?.version === frozen.version };
    return { task, spec, recent: control.runs(id).slice(0, 8), ...module };
  }

  function recordedRun(id: string): Run {
    const run = control.run(id);
    const ownsLegacyRun = run.principal === undefined && [readingTaskId, feedCheckTaskId].includes(run.taskId);
    if (run.principal !== localPrincipal && !ownsLegacyRun) throw new DomainError('NOT_FOUND', 'Run not found');
    return run;
  }

  const port: ReadingHttpPort = {
    studio,
    releases,
    memory,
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
      start(id, key) {
        if (id === readingTaskId) return port.run(key);
        if (id === feedCheckTaskId) return port.checkCapability(feedCapability, key);
        if (id === offersTaskId) return startOffers(key);
        if (dream.isWorker(id)) return startDream(key, dream.taskScope(id));
        if (registeredTaskIds.has(id)) {
          const owner = localTasks.loaded.get(id);
          if (!owner) throw new DomainError('DENIED', '任务模块未装载');
          const result = control.startRun({ taskId: id, triggerId: `local-task:${id}`,
            principal: localPrincipal, cause: 'manual', idempotencyKey: key, hop: 0 },
          run => requireLocalBinding(run.bindings, owner), { defaultTimeoutMs: localTaskTimeoutMs });
          drain();
          if (result.disposition !== 'duplicate') observe(result.run.id);
          return result;
        }
        throw new DomainError('DENIED', isRetiredTask(id) ? '该任务已停用' : '请从该任务的专用入口运行');
      },
      setEnabled(id, enabled) {
        if (isRetiredTask(id)) throw new DomainError('DENIED', '该任务已停用');
        control.setEnabled(id, enabled);
        return taskSummary(id);
      },
    },
    development: {
      prepareCandidate,
      async develop(sessionId, request) {
        if (!chat?.configured() || !studioConfigurationHash) throw new DomainError('DENIED', '工坊模型未配置');
        const session = studio.session(sessionId);
        if (request.taskId !== session.target.taskId || request.baseRevision !== session.target.baseRevision) {
          throw new DomainError('CONFLICT', '工坊任务或修订不匹配');
        }
        if (!session.messages.length) throw new DomainError('INVALID_INPUT', '先保存至少一条修改请求');
        const idempotencyKey = createHash('sha256').update(JSON.stringify([sessionId, request.requestId])).digest('hex');
        const result = control.startRun({ taskId: studioTaskId, triggerId: 'studio', principal: localPrincipal,
          cause: 'manual', idempotencyKey, hop: 0 }, current => development.save(current.id, {
          sessionId, taskId: request.taskId, baseRevision: request.baseRevision, configurationHash: studioConfigurationHash,
          messages: session.messages.map(({ id, text }) => ({ id, text })),
        }));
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
        cause: 'manual', idempotencyKey, hop: 0 });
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
        briefing: briefings.forRun(id), ...(collection && { newsSources: collection.sources,
          ...(collection.configurationHash && { newsEditorial: { runId: editorRunId } }) }) };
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
  };

  return {
    ...port,
    start() {
      remindersTick();
      scheduleOffers();
      scheduleDream();
      drain();
      timer ??= setInterval(() => {
        drain();
        try {
          remindersTick();
          scheduleOffers();
          scheduleDream();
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
      await Promise.all(inFlight.values());
      try {
        await kernel.close();
      } finally {
        store.close();
      }
    },
  };
}
