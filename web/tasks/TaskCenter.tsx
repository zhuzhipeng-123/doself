import { useEffect, useState } from 'react';
import type { TaskSummary } from '../../src/contracts/tasks.js';
import type { Run } from '../../src/contracts/control.js';
import type { AgentSettings } from '../../src/contracts/agent-task.js';
import { TaskContext } from './TaskContext.js';
import { AgentEditor } from './AgentEditor.js';
import { TaskModelSettings } from './TaskModelSettings.js';

type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
const path = '/api/v1/tasks';
const json = (value: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });

export function TaskCenter({ request, viewRun }: { request: Request; viewRun: (id: string) => void }) {
  const [items, setItems] = useState<TaskSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showContext, setShowContext] = useState<string>();
  const [showModels, setShowModels] = useState<string>();
  const [editAgent, setEditAgent] = useState<string | null>();
  const refresh = async () => setItems((await request<{ items: TaskSummary[] }>(path)).items);
  useEffect(() => { void refresh().catch(cause => setError(cause.message)); }, []);
  useEffect(() => {
    if (items.length && location.hash.startsWith('#task-')) {
      document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: 'start' });
    }
  }, [items.length]);

  async function perform(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try { await work(); await refresh(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '操作失败'); }
    finally { setBusy(false); }
  }

  return <section className="briefing-panel">
    <h2>任务</h2>
    {error && <p role="alert" className="notice error">{error}</p>}
    <div className="article-actions"><button type="button" className="quiet" disabled={busy}
      onClick={() => setEditAgent(null)}>新建 Agent 任务</button></div>
    {editAgent === null && <AgentEditor busy={busy} cancel={() => setEditAgent(undefined)} save={values => void perform(async () => {
      await request(`${path}/agent`, json(values));
      setEditAgent(undefined);
    })} />}
    <div className="article-stack">{items.map(({ task, spec, recent, moduleLoaded, isolationReady, agent, daily }) =>
      <article className="article" id={`task-${task.id}`} key={task.id}>
      <div className="article-meta"><span>{spec.kind === 'agent' ? 'Agent' : '自动化'}</span><span>修订 {task.revision}</span>
        <span>{moduleLoaded === false ? '模块未装载' : !task.enabled ? '已停用' : isolationReady === false ? '隔离环境不可用'
          : agent?.ready === false ? '待配置模型授权' : '已启用'}</span></div>
      <h3>{spec.title}</h3>
      <p className="studio-state">{spec.timezone} · 模型调用上限 {spec.modelBudget}</p>
      {daily && <p className="studio-state">每天 {String(daily.hour).padStart(2, '0')}:{String(daily.minute).padStart(2, '0')}</p>}
      {agent?.ready && <p className="studio-state">{agent.provider} · {agent.model} · {agent.harness}</p>}
      <details><summary>运行配置</summary><ul>{spec.steps.map(step => <li key={step.id}><code>{step.capability}</code></li>)}</ul></details>
      <div className="article-actions">
        {task.id === 'reading' && <a className="quiet" href="/reading">打开阅读收藏</a>}
        {['model-offers', 'offer-probe'].includes(task.id) && <a className="quiet" href="/?view=briefings">打开免费活动</a>}
        {task.id === 'studio-development' && <a className="quiet" href="/?view=studio">打开工坊</a>}
        {!['studio-development', 'channel-demo', 'offer-probe'].includes(task.id) && <button type="button" className="quiet"
          disabled={busy || !task.enabled || moduleLoaded === false || isolationReady === false || agent?.ready === false}
          onClick={() => void perform(async () => { const result = await request<{ run: Run }>(`${path}/${task.id}/runs`, { method: 'POST',
            headers: { 'Idempotency-Key': crypto.randomUUID() } });
            if (agent) viewRun(result.run.id);
          })}>运行</button>}
        {agent && <button type="button" className="quiet" disabled={busy} onClick={() => setEditAgent(task.id)}>编辑任务</button>}
        <button type="button" className="quiet" disabled={busy} onClick={() => void perform(async () => {
          await request(`${path}/${task.id}/enabled`, json({ enabled: !task.enabled }));
        })}>{task.enabled ? '停用' : '启用'}</button>
        <button type="button" className="quiet" aria-expanded={showContext === task.id}
          onClick={() => setShowContext(value => value === task.id ? undefined : task.id)}>Context</button>
        <button type="button" className="quiet" aria-expanded={showModels === task.id}
          onClick={() => setShowModels(value => value === task.id ? undefined : task.id)}>模型设置</button>
      </div>
      {agent && editAgent === task.id && <AgentEditor key={task.id} busy={busy} cancel={() => setEditAgent(undefined)}
        initial={{ taskId: task.id, title: spec.title, ...spec.settings?.agentTask as AgentSettings }}
        save={({ taskId, ...values }) => void perform(async () => {
          await request(`${path}/${taskId}/agent`, json({ ...values, expectedRevision: task.revision }));
          setEditAgent(undefined);
        })} />}
      {showContext === task.id && <TaskContext key={task.id} taskId={task.id} request={request} />}
      {showModels === task.id && <TaskModelSettings key={task.id} taskId={task.id} hasModelStep={spec.modelBudget > 0} request={request} onSaved={refresh} />}
      {!!recent.length && <details><summary>最近运行</summary>{recent.map((run: Run) => <button type="button" className="run-row" key={run.id}
        onClick={() => viewRun(run.id)}><span>{new Date(run.createdAt).toLocaleString('zh-CN')}</span><span>{run.state}</span></button>)}</details>}
    </article>)}</div>
  </section>;
}
