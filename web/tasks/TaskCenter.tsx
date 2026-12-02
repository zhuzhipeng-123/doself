import { useEffect, useState } from 'react';
import type { TaskSummary } from '../../src/contracts/tasks.js';
import type { Run } from '../../src/contracts/control.js';

type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
const path = '/api/v1/tasks';
const json = (value: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });

export function TaskCenter({ request, viewRun }: { request: Request; viewRun: (id: string) => void }) {
  const [items, setItems] = useState<TaskSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const refresh = async () => setItems((await request<{ items: TaskSummary[] }>(path)).items);
  useEffect(() => { void refresh().catch(cause => setError(cause.message)); }, []);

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
    <div className="article-stack">{items.map(({ task, spec, recent, moduleLoaded }) => <article className="article" key={task.id}>
      <div className="article-meta"><span>{spec.kind === 'agent' ? 'Agent' : '自动化'}</span><span>修订 {task.revision}</span>
        <span>{moduleLoaded === false ? '模块未装载' : task.enabled ? '已启用' : '已停用'}</span></div>
      <h3>{spec.title}</h3>
      <p className="studio-state">{spec.timezone} · 模型调用上限 {spec.modelBudget}</p>
      <details><summary>运行配置</summary><ul>{spec.steps.map(step => <li key={step.id}><code>{step.capability}</code></li>)}</ul></details>
      <div className="article-actions">
        {!['studio-development', 'channel-demo', 'offer-probe'].includes(task.id) && <button type="button" className="quiet" disabled={busy || !task.enabled || moduleLoaded === false}
          onClick={() => void perform(async () => { await request(`${path}/${task.id}/runs`, { method: 'POST',
            headers: { 'Idempotency-Key': crypto.randomUUID() } }); })}>运行</button>}
        <button type="button" className="quiet" disabled={busy} onClick={() => void perform(async () => {
          await request(`${path}/${task.id}/enabled`, json({ enabled: !task.enabled }));
        })}>{task.enabled ? '停用' : '启用'}</button>
      </div>
      {!!recent.length && <details><summary>最近运行</summary>{recent.map((run: Run) => <button type="button" className="run-row" key={run.id}
        onClick={() => viewRun(run.id)}><span>{new Date(run.createdAt).toLocaleString('zh-CN')}</span><span>{run.state}</span></button>)}</details>}
    </article>)}</div>
  </section>;
}
