import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import type { Article, ReadingAction, ReadingHttpPort, ReadingSection, ReadingView } from '../../src/contracts/reading.js';
import type { Run } from '../../src/contracts/control.js';
import type { CapabilityEntry } from '../../src/contracts/capabilities.js';
import { Studio } from './Studio.js';
import { WechatAccounts } from './WechatAccounts.js';
import { Inbox } from './Inbox.js';
import { RunTrace } from '../components/RunTrace.js';
import { RunFeedback } from '../components/RunFeedback.js';
import { Memory } from '../memory/Memory.js';
import { Briefings } from '../briefings/Briefings.js';
import { DreamReview } from '../dream/DreamReview.js';
import { TaskCenter } from '../tasks/TaskCenter.js';
import { ChannelStatus } from '../components/ChannelStatus.js';
import { Overview, runStateLabel } from '../console/Overview.js';
import { DshWeb } from '../console/DshWeb.js';
import { WorkbenchSettings } from '../console/WorkbenchSettings.js';
import type { WorkspaceOverview } from '../../src/contracts/overview.js';
import type { MouseEvent } from 'react';
import './styles.css';

type Screen = 'home' | 'latest' | 'saved' | 'later' | 'runs' | 'capabilities' | 'studio' | 'inbox' | 'memory' | 'briefings' | 'dream' | 'tasks' | 'channels' | 'dsh' | 'settings';
type Evidence = ReturnType<ReadingHttpPort['evidence']>;
const navigation: Record<Screen, string> = {
  home: '工作台', latest: '最新一期', saved: '收藏', later: '稍后读', runs: '运行记录', capabilities: '能力', studio: '工坊', inbox: '收件箱',
  memory: '记忆', briefings: '免费活动', dream: '整理', tasks: '任务', channels: '渠道', dsh: 'DSH', settings: '设置',
};
const primaryNavigation = ['home', 'tasks', 'inbox', 'studio', 'settings'] as const;
const settingsNavigation = ['settings', 'channels', 'capabilities', 'dsh'] as const;
const taskNavigation = ['tasks', 'runs', 'briefings', 'memory', 'dream'] as const;
const readingScreens = ['latest', 'saved', 'later'] as const;
const isReading = (screen: Screen) => readingScreens.some(target => target === screen);
const runStatus: Record<Run['state'], string> = {
  queued: '排队中', running: '采集中', waiting_user: '等待确认', waiting_external: '等待外部响应',
  paused: '已暂停', succeeded: '已完成', failed: '采集失败', cancelled: '已取消',
};
const sourceStatus = { updated: '已更新', empty: '空刊', not_modified: '未变化', failed: '抓取失败', catalog: '已收录' };
const sectionNames: Record<ReadingSection, string> = { wechat: '公众号内容', news: '卡兹克新闻' };
const formatter = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Singapore', month: 'numeric', day: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const date = (value: string | null) => value && Number.isFinite(Date.parse(value)) ? formatter.format(new Date(value)) : '—';

function selectedScreen(): Screen {
  const url = new URL(location.href);
  if (url.pathname === '/dsh') return 'dsh';
  const value = url.searchParams.get('view');
  return value && value !== 'dsh' && Object.hasOwn(navigation, value) ? value as Screen : url.pathname === '/reading' ? 'latest' : 'home';
}

function selectedRun() {
  const value = new URL(location.href).searchParams.get('run');
  return value && /^[a-f0-9-]{36}$/.test(value) ? value : undefined;
}

function screenUrl(screen: Screen) {
  if (screen === 'home') return '/';
  if (screen === 'dsh') return '/dsh';
  if (screen === 'latest') return '/reading';
  return isReading(screen) ? `/reading?view=${screen}` : `/?view=${screen}`;
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error('连接不到本机 DoSelf 服务，请确认服务正在运行。');
  }
  if (!response.ok) {
    const issue = await response.json();
    throw new Error(issue.sanitizedMessage || '操作未完成，请重试。');
  }
  return response.json() as Promise<T>;
}

function actionLabel(action: ReadingAction['action'], value: boolean) {
  if (action === 'save') return value ? '已收藏' : '已取消收藏';
  if (action === 'readLater') return value ? '已加入稍后读' : '已移出稍后读';
  return value ? '已标为已读' : '已标为未读';
}

function ArticleCard({ article, onAction, waiting, lead }: {
  article: Article; onAction: (input: ReadingAction) => void; waiting: boolean; lead?: boolean;
}) {
  const aggregated = article.sources.some(source => source.id === 'aihot');
  const original = article.originalUrl ?? article.url;
  return <article className={lead ? 'article article-lead' : 'article'}>
    <div className="article-meta">
      <span>{[...new Set(article.sources.map(source => source.name))].join(' · ')}</span>
      {article.publishedAt && <time dateTime={article.publishedAt}>{date(article.publishedAt)}</time>}
      {article.readAt && <span className="read-tag">已读</span>}
    </div>
    <h3><a href={original} target="_blank" rel="noreferrer">{article.title}</a></h3>
    {article.excerpt && <p className="excerpt">{article.excerpt}</p>}
    <div className="article-actions">
      <a className="original" href={original} target="_blank" rel="noreferrer">
        {aggregated && !article.originalUrl ? '在 AIHOT 阅读' : '打开原文'} <span aria-hidden="true">↗</span>
      </a>
      {aggregated && article.originalUrl && <a href={article.url} target="_blank" rel="noreferrer">AIHOT 摘要 ↗</a>}
      {article.github.slice(0, 1).map(url => <a key={url} href={url} target="_blank" rel="noreferrer">GitHub ↗</a>)}
      <div className="action-buttons">
        {([
          ['save', article.saved, article.saved ? '取消收藏' : '收藏'],
          ['readLater', article.readLater, article.readLater ? '移出稍后读' : '稍后读'],
          ['read', Boolean(article.readAt), article.readAt ? '标为未读' : '标为已读'],
        ] as const).map(([action, value, label]) => (
          <button key={action} type="button" aria-pressed={value} disabled={waiting}
            onClick={() => onAction({ ...article.collectionRef, action, value: !value })}>{label}</button>
        ))}
      </div>
    </div>
  </article>;
}

function Workspace() {
  const [data, setData] = useState<ReadingView>();
  const [screen, setScreen] = useState(selectedScreen);
  const [overview, setOverview] = useState<WorkspaceOverview>();
  const [overviewError, setOverviewError] = useState('');
  const [overviewAttempt, setOverviewAttempt] = useState(0);
  const [runId, setRunId] = useState(selectedRun);
  const [evidence, setEvidence] = useState<Evidence>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [wechatAccountsOpen, setWechatAccountsOpen] = useState(false);
  const [tools, setTools] = useState<CapabilityEntry[]>([]);
  const [query, setQuery] = useState('');
  const requestSeq = useRef(0);
  const readingScreen = isReading(screen);
  const settingsScreen = settingsNavigation.some(item => item === screen);
  const taskScreen = taskNavigation.some(item => item === screen);
  const activeNav = settingsScreen ? 'settings' : readingScreen || taskScreen ? 'tasks' : screen;
  const busy = data?.runs.some(run => run.state === 'queued' || run.state === 'running') ?? false;
  const fetchView = useCallback(async () => {
    const sequence = ++requestSeq.current;
    const next = await request<ReadingView>('/api/v1/reading');
    if (sequence === requestSeq.current) setData(next);
  }, []);
  const fail = useCallback((cause: unknown) => setError(cause instanceof Error ? cause.message : '操作未完成，请重试。'), []);
  const loadCapabilities = useCallback(async () => {
    const data = await request<{ items: CapabilityEntry[] }>('/api/v1/capabilities');
    setTools(data.items);
  }, []);

  useEffect(() => {
    const handleBack = () => { setScreen(selectedScreen()); setRunId(selectedRun()); };
    window.addEventListener('popstate', handleBack);
    return () => window.removeEventListener('popstate', handleBack);
  }, []);

  useEffect(() => {
    if (readingScreen) fetchView().catch(fail);
  }, [readingScreen, fail, fetchView]);

  useEffect(() => {
    const controller = new AbortController();
    const load = () => request<WorkspaceOverview>('/api/v1/overview', { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) { setOverview(value); setOverviewError(''); } })
      .catch(cause => {
        if (!controller.signal.aborted) setOverviewError(cause instanceof Error ? cause.message : '工作区状态读取失败');
      });
    void load();
    const timer = ['home', 'runs'].includes(screen) ? window.setInterval(() => void load(), 3000) : undefined;
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [screen, overviewAttempt]);

  function retryOverview() {
    setOverviewError('');
    setOverviewAttempt(attempt => attempt + 1);
  }

  useEffect(() => {
    if (!readingScreen || !busy) return;
    const timer = window.setInterval(() => { fetchView().catch(fail); }, 700);
    return () => window.clearInterval(timer);
  }, [readingScreen, busy, fail, fetchView]);

  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(''), 2600);
    return () => window.clearTimeout(timer);
  }, [message]);

  useEffect(() => {
    if (screen !== 'capabilities') return;
    loadCapabilities().catch(fail);
  }, [screen, fail, loadCapabilities]);

  const checking = tools.some(item => item.lastCheck?.state === 'queued' || item.lastCheck?.state === 'running');
  useEffect(() => {
    if (screen !== 'capabilities' || !checking) return;
    const timer = window.setInterval(() => loadCapabilities().catch(fail), 750);
    return () => window.clearInterval(timer);
  }, [screen, checking, fail, loadCapabilities]);

  useEffect(() => {
    if (!runId || screen !== 'runs') return;
    const controller = new AbortController();
    const path = `/api/v1/runs/${runId}`;
    let stream: EventSource | undefined;
    const snapshot = () => request<Evidence>(path, { signal: controller.signal });
    snapshot()
      .then(result => {
        if (controller.signal.aborted) return;
        setEvidence(result);
        if (['succeeded', 'failed', 'cancelled'].includes(result.run.state)) return;
        stream = new EventSource(`${path}/events?after=${result.events.at(-1)?.seq ?? 0}`);
        const reload = () => snapshot().then(updated => {
          if (controller.signal.aborted) return;
          setEvidence(current => current?.run.id === runId && current.run.stateVersion <= updated.run.stateVersion ? updated : current);
        }).catch(cause => { if (!controller.signal.aborted) fail(cause); });
        stream.addEventListener('run-event', reload);
        stream.addEventListener('close', () => {
          stream?.close();
          void reload();
        });
      })
      .catch(cause => { if (!controller.signal.aborted) fail(cause); });
    return () => {
      controller.abort();
      stream?.close();
    };
  }, [fail, runId, screen]);

  function go(target: Screen) {
    if (target !== screen) history.pushState({}, '', screenUrl(target));
    setScreen(target);
    if (target !== 'runs') setRunId(undefined);
  }

  function follow(event: MouseEvent<HTMLAnchorElement>, target: Screen) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (target === 'dsh' || screen === 'dsh') return;
    event.preventDefault();
    go(target);
  }

  function showRun(id: string) {
    if (id !== runId || screen !== 'runs') history.pushState({}, '', `${screenUrl('runs')}&run=${encodeURIComponent(id)}`);
    if (id !== runId) setEvidence(undefined);
    setRunId(id);
    setScreen('runs');
  }

  function cancel(run: Run) {
    void mutate(async () => {
      const changed = await request<Run>(`/api/v1/runs/${run.id}/cancel`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: crypto.randomUUID(), expectedRevision: run.stateVersion }),
      });
      setEvidence(current => current?.run.id === changed.id && current.run.stateVersion < changed.stateVersion
        ? { ...current, run: changed } : current);
    }, '已提交取消请求。');
  }

  async function mutate(work: () => Promise<unknown>, success: string) {
    setPending(true);
    setError('');
    setMessage('');
    try {
      await work();
      await fetchView();
      setMessage(success);
    } catch (cause) {
      fail(cause);
    } finally {
      setPending(false);
    }
  }

  function start() {
    void mutate(() => request('/api/v1/tasks/reading/runs', {
      method: 'POST', headers: { 'Idempotency-Key': crypto.randomUUID() },
    }), '已启动阅读任务。');
  }

  function check(id: string) {
    void mutate(async () => {
      await request(`/api/v1/capabilities/${encodeURIComponent(id)}/checks`, {
        method: 'POST', headers: { 'Idempotency-Key': crypto.randomUUID() },
      });
      await loadCapabilities();
    }, '已启动能力检查。');
  }

  function update(action: ReadingAction) {
    void mutate(async () => {
      await request('/api/v1/reading/actions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action),
      });
      if (screen === 'runs' && runId) {
        const updated = await request<Evidence>(`/api/v1/runs/${runId}`);
        setEvidence(current => current?.run.id === runId ? updated : current);
      }
    }, actionLabel(action.action, action.value));
  }

  function add(event: FormEvent<HTMLFormElement>, section?: ReadingSection) {
    event.preventDefault();
    void mutate(async () => {
      await request('/api/v1/reading/links', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url, title, section }),
      });
      setUrl('');
      setTitle('');
    }, section === 'wechat' ? '公众号文章已收录并收藏。' : '链接已收藏。');
  }

  const latestRun = data?.runs[0];
  const list: Article[] = screen === 'saved' ? data?.saved ?? [] :
    screen === 'later' ? data?.later ?? [] : data?.latest?.articles ?? [];
  const sections = data?.sections ?? [];
  const editions = sections.map(section => ({
    section, articles: [...new Map([
      ...(data?.latest?.articles.filter(item => item.sources.some(source => source.section === section)) ?? []),
      ...(section === 'wechat' ? (data?.manualWechat ?? []).filter(manual =>
        !data?.latest?.articles.some(item => item.articleId === manual.articleId && item.sources.some(source => source.section === section))) : []),
    ].map(item => [item.articleId, item])).values()],
  }));
  const counts: Partial<Record<Screen, number>> = { latest: data ? sections.length
    ? new Set(editions.flatMap(section => section.articles.map(article => article.articleId))).size
    : data.latest?.articles.length : undefined,
    saved: data?.saved.length, later: data?.later.length };
  const grouped = screen === 'latest' && sections.length > 0;
  const matched = tools.filter(tool => [tool.id, tool.kind, tool.name, tool.description]
    .some(value => value.toLowerCase().includes(query.trim().toLowerCase())));

  return <>
    <header className="masthead">
      <div className="product-shell top-row">
        <a className="brand" href="/" onClick={event => follow(event, 'home')}><span aria-hidden="true" className="brand-mark"><i /><i /><i /></span>DoSelf</a>
        <span className="local"><i aria-hidden="true" /> 本机工作区</span>
      </div>
    </header>
    <main className="product-shell product-layout">
      <nav className="workspace-navigation" aria-label="工作区导航">
        <div className="navigation-group">
          {primaryNavigation.map(target => <a href={screenUrl(target)} key={target}
            aria-current={target === activeNav ? 'page' : undefined}
            onClick={event => follow(event, target)}>{navigation[target]}
            {target === 'inbox' && Boolean(overview?.waiting) && <span>{overview?.waiting}</span>}</a>)}
        </div>
      </nav>
      <div className="product-content">
      {settingsScreen && <nav className="workspace-subnav" aria-label="设置导航">
        {settingsNavigation.map(target => <a key={target} href={screenUrl(target)} aria-current={target === screen ? 'page' : undefined}
          onClick={event => follow(event, target)}>{target === 'settings' ? '首页配置' : navigation[target]}</a>)}
      </nav>}
      {taskScreen && <nav className="workspace-subnav" aria-label="任务导航">
        {(['runs', 'memory'] as const).map(target => <a key={target} href={screenUrl(target)}
          aria-current={target === screen || (target === 'memory' && screen === 'dream') ? 'page' : undefined}
          onClick={event => follow(event, target)}>{navigation[target]}</a>)}
      </nav>}
      {screen === 'home' ? <Overview snapshot={overview} error={overviewError} retry={retryOverview} /> : screen === 'settings'
        ? <WorkbenchSettings tasks={overview?.tasks} error={overviewError} retry={retryOverview} /> : <>
      {readingScreen ? <div className="hero">
        <div>
          <h1>阅读收藏</h1>
          <p>{data?.latest ? `最新一期 · ${date(data.latest.createdAt)}` : '公众号文章和 AIHOT 精选新闻。'}</p>
        </div>
        <button type="button" className="run-button" onClick={start}
          disabled={pending || busy || !data?.task.enabled}>
          <span aria-hidden="true" className={busy ? 'running-icon' : 'play-icon'} />
          {busy ? '采集中…' : '运行'}
        </button>
      </div> : <h1 className="sr-only">{navigation[screen]}</h1>}
      {readingScreen && <nav className="navigation" aria-label="阅读收藏">
        {readingScreens.map(target => (
          <a href={screenUrl(target)} key={target} aria-current={target === screen ? 'page' : undefined}
            onClick={event => follow(event, target)}>{navigation[target]}{counts[target] !== undefined && <span>{counts[target]}</span>}</a>
        ))}
      </nav>}
      {error && <p className="notice error" role="alert">{error}</p>}
      <span role="status" className={message ? 'toast' : 'sr-only'}>{message}</span>
      <div className={`workspace${readingScreen ? '' : ' workspace-wide'}`}>
        <section className="primary" aria-label={navigation[screen]}>
          {screen === 'dsh' ? <DshWeb request={request} /> : screen === 'tasks' ? <TaskCenter request={request} viewRun={showRun} /> : screen === 'channels' ? <ChannelStatus request={request} viewRun={showRun} /> :
            screen === 'dream' ? <DreamReview request={request} viewRun={showRun} /> : screen === 'briefings' ? <Briefings request={request} viewRun={showRun} /> :
            screen === 'memory' ? <Memory request={request} /> : screen === 'inbox' ? <Inbox request={request} viewRun={showRun} /> :
            screen === 'studio' ? <Studio request={request} viewRun={showRun} /> : screen === 'capabilities' ? <>
            <h2>能力目录</h2>
            <div className="link-form"><label className="sr-only" htmlFor="capability-query">搜索能力</label>
              <input id="capability-query" value={query} placeholder="搜索 CLI、Skill 或能力名称"
                onChange={event => setQuery(event.target.value)} /></div>
            {!matched.length && <p className="empty">没有匹配的能力。</p>}
            <div className="article-stack">{matched.map(tool => <article className="article" key={tool.id}>
              <div className="article-meta"><span>{tool.kind === 'cli' ? 'CLI' : tool.kind === 'skill' ? 'Skill' : '自动化步骤'}</span>
                <code>{tool.id}</code><span>v{tool.version}</span></div>
              <h3>{tool.name}</h3><p className="excerpt">{tool.description}</p>
              <p className="capability-command"><code>{tool.usage}</code></p>
              <div className="article-meta">
                {tool.dependencies.length > 0 && <span>依赖 · {tool.dependencies.join('、')}</span>}
                {tool.referencedBy.includes('reading') && <span>引用任务 · 阅读收藏</span>}
              </div>
              <div className="article-actions">
                {tool.canCheck && <button type="button" className="quiet" onClick={() => check(tool.id)}
                  disabled={pending || checking}>运行能力检查</button>}
                {tool.lastCheck && <button type="button" className="quiet" onClick={() => showRun(tool.lastCheck!.runId)}>
                  检查证据 · {runStatus[tool.lastCheck.state]}</button>}
                {tool.lastUsed && <button type="button" className="quiet" onClick={() => showRun(tool.lastUsed!.runId)}>上次调用 ↗</button>}
              </div>
            </article>)}</div>
          </> : screen === 'runs' ? <>
            <h2>运行记录</h2>
            {overviewError && <p role="alert" className="notice error">{overviewError}</p>}
            {!overview?.recent.length && !runId && !overviewError && <p className="empty">{overview ? '在任务页运行任务后，即可查看运行证据。' : '正在读取运行记录…'}</p>}
            {overview?.recent.map(run => <button type="button" className="run-row" key={run.id}
              aria-expanded={run.id === runId} onClick={() => showRun(run.id)}>
              <span>{run.title} · {date(run.createdAt)} · 修订 {run.revision}</span>
              <span className={`status ${run.state}`}>{run.taskId === 'reading' ? runStatus[run.state] : runStateLabel[run.state]}</span>
            </button>)}
            {evidence?.run.id === runId && evidence && <section className="evidence">
              <h3>运行证据</h3>
              <dl>
                <dt>Run</dt><dd><code>{evidence.run.id}</code></dd>
                <dt>状态</dt><dd>{evidence.run.state === 'running' && evidence.run.cancelRequested
                  ? '正在取消' : evidence.agent && evidence.run.state === 'running' ? '运行中'
                    : evidence.agent && evidence.run.state === 'failed' ? '运行失败' : runStatus[evidence.run.state]}</dd>
                <dt>模型调用</dt><dd>{evidence.run.modelCalls} 次</dd>
                {evidence.observerFailures > 0 && <><dt>本机观测器失败</dt><dd>{evidence.observerFailures} 次</dd></>}
                {evidence.edition && <><dt>产物</dt><dd><code>{evidence.edition.id}</code></dd>
                  <dt>SHA-256</dt><dd><code>{evidence.edition.hash}</code></dd></>}
              </dl>
              {evidence.agent && <section>
                <h4>Agent 结果</h4>
                <p className="studio-state">{evidence.agent.execution.provider} · {evidence.agent.execution.model} · {evidence.agent.execution.harness}</p>
                {evidence.agent.reply && <pre className="agent-answer">{evidence.agent.reply.answer}</pre>}
                {evidence.run.reason && <p role="status">状态详情 · <code>{evidence.run.reason}</code></p>}
              </section>}
              {['queued', 'running', 'waiting_user', 'paused'].includes(evidence.run.state) && !evidence.run.cancelRequested &&
                <button type="button" className="quiet" disabled={pending} onClick={() => cancel(evidence.run)}>取消运行</button>}
              <RunTrace run={evidence.run} events={evidence.events} />
              {evidence.feedback !== undefined && <RunFeedback key={evidence.run.id} runId={evidence.run.id}
                current={evidence.feedback} request={request} />}
              {evidence.newsEditorial?.runId && <button type="button" className="quiet"
                onClick={() => showRun(evidence.newsEditorial!.runId!)}>查看日报编辑运行</button>}
              {evidence.run.taskId === 'daily-news-editor' && evidence.run.parentRunId && <button type="button" className="quiet"
                onClick={() => showRun(evidence.run.parentRunId!)}>查看日报采集运行</button>}
              {evidence.briefing && <details><summary>刊期产物 · {evidence.briefing.issueDate}</summary>
                <ol>{evidence.briefing.items.map(item => <li key={item.itemKey}>
                  {'originalUrl' in item ? <a href={item.originalUrl} target="_blank" rel="noreferrer">{item.title}</a> : item.title}
                </li>)}</ol>
              </details>}
              {evidence.edition?.articles.length ? <>
                <h3>本次文章</h3>
                {evidence.edition.articles.map(article =>
                  <ArticleCard key={article.articleId} article={article} waiting={pending} onAction={update} />)}
              </> : null}
            </section>}
          </> : <>
            {screen === 'saved' && <form className="link-form" onSubmit={add}>
              <label htmlFor="manual-link" className="sr-only">原文链接</label>
              <input type="url" id="manual-link" value={url} placeholder="粘贴原文链接" required
                maxLength={4000} onChange={event => setUrl(event.target.value)} />
              <button type="submit" disabled={pending}>添加链接</button>
            </form>}
            {!data && !error && <p className="empty">正在载入阅读收藏…</p>}
            {data && !grouped && list.length === 0 && <div className="empty">
              <h2>{screen === 'latest' ? '还没有文章' : screen === 'saved' ? '还没有收藏' : '稍后读为空'}</h2>
              <p>{screen === 'latest' ? '点「运行」收取订阅里的最新文章。' : '从最新一期选一篇想留存的文章。'}</p>
              {screen !== 'latest' && <a href={screenUrl('latest')}>去最新一期 ↗</a>}
            </div>}
            {grouped ? editions.map(({ section, articles }) => <section className="reading-section" key={section}
              aria-labelledby={`section-${section}`}>
              <header className="reading-section-header"><h2 id={`section-${section}`}>{sectionNames[section]}</h2>
                <span>{articles.length} 篇</span></header>
              {section === 'wechat' && <details className="wechat-import" onToggle={event => setWechatAccountsOpen(event.currentTarget.open)}>
                <summary>搜索与导入公众号</summary>
                {wechatAccountsOpen && <WechatAccounts request={request} onImport={fetchView} />}
              </details>}
              {section === 'wechat' && <details className="wechat-import">
                <summary>添加公众号文章</summary>
                <form className="link-form wechat-form" onSubmit={event => add(event, 'wechat')}>
                  <label htmlFor="wechat-url">公众号原文链接</label>
                  <input type="url" id="wechat-url" value={url} placeholder="https://mp.weixin.qq.com/s/…" required
                    maxLength={4000} onChange={event => setUrl(event.target.value)} />
                  <label htmlFor="wechat-title">标题（选填）</label>
                  <input id="wechat-title" value={title} maxLength={500} onChange={event => setTitle(event.target.value)} />
                  <button type="submit" disabled={pending}>收录文章</button>
                </form>
              </details>}
              {articles.length ? <div className="article-stack">
                {articles.map((article, index) => <ArticleCard key={article.articleId} article={article} waiting={pending}
                  onAction={update} lead={index === 0} />)}
              </div> : <p className="empty">{section === 'wechat' ? '点「运行」读取已收录的文章，也可以添加新链接。'
                : '点「运行」更新 AIHOT 精选新闻。'}</p>}
            </section>) : <div className="article-stack">
              {list.map((article, index) => <ArticleCard key={article.articleId} article={article}
                waiting={pending} onAction={update} lead={index === 0 && screen === 'latest'} />)}
            </div>}
          </>}
        </section>
        {readingScreen && <aside className="sidebar" aria-label="采集概况">
          <section className="side-panel">
            <h2>上次阅读运行</h2>
            {latestRun ? <>
              <div className="side-row"><span className={`status ${latestRun.state}`}>{runStatus[latestRun.state]}</span>
                <time dateTime={latestRun.createdAt}>{date(latestRun.createdAt)}</time></div>
              <div className="side-row"><span>模型调用</span><strong>{latestRun.modelCalls} 次</strong></div>
              <button type="button" className="quiet" onClick={() => showRun(latestRun.id)}>查看运行证据 ↗</button>
            </> : <p>运行后可查看状态和产物。</p>}
          </section>
          <section className="side-panel">
            <h2>订阅来源</h2>
            {data?.sources.length ? data.sources.map(({ source, status, lastSuccessAt, error: sourceError }) => (
              <div key={source.id} className="source">
                <div className="side-row"><a href={source.url} target="_blank" rel="noreferrer">{source.name}</a>
                  <span className={`source-state ${status}`}>{sourceStatus[status]}</span></div>
                <p>{status === 'catalog' ? '来自已核验的公开原文链接' : <>上次成功 {date(lastSuccessAt)}</>}
                  {sourceError && <code> · {sourceError}</code>}</p>
              </div>
            )) : <p>运行后可查看信源状态。</p>}
          </section>
          {Boolean(data?.reminders.length) && <section className="side-panel">
            <h2>待阅读提醒</h2>
            {data?.reminders.map(item => <p key={item.articleId}>{item.title}</p>)}
          </section>}
        </aside>}
      </div>
      </>}
      </div>
    </main>
  </>;
}

createRoot(document.getElementById('root')!).render(<Workspace />);
