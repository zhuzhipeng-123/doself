import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { ConfiguredContextModule, ContextDiff, ContextRevision, ContextRevisionInfo } from '../../src/contracts/context.js';

type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
const json = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export function TaskContext({ taskId, request }: { taskId: string; request: Request }) {
  const path = `/api/v1/context/${encodeURIComponent(taskId)}`;
  const [current, setCurrent] = useState<ContextRevision>();
  const [history, setHistory] = useState<ContextRevisionInfo[]>([]);
  const [modules, setModules] = useState<ConfiguredContextModule[]>([]);
  const [previous, setPrevious] = useState('');
  const [diff, setDiff] = useState<ContextDiff>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const load = async (signal?: AbortSignal) => {
    const [revision, timeline] = await Promise.all([request<ContextRevision>(path, { signal }),
      request<{ items: ContextRevisionInfo[] }>(`${path}/history`, { signal })]);
    if (signal?.aborted) return;
    setCurrent(revision);
    setModules(revision.modules);
    setHistory(timeline.items);
    setPrevious('');
    setDiff(undefined);
  };
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '读取 Context 失败');
    });
    return () => controller.abort();
  }, [path, request]);
  async function run(action: () => Promise<unknown>) {
    setPending(true);
    setError('');
    try { await action(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : '更新 Context 失败'); }
    finally { setPending(false); }
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      await request(path, json({ expectedRevision: current!.revision, modules, reason: '网页更新 Context' }));
      await load();
    });
  }
  function update(index: number, patch: Partial<ConfiguredContextModule>) {
    setModules(rows => rows.map((item, position) => position === index ? { ...item, ...patch } : item));
  }
  return <section className="studio-release" aria-label="任务 Context">
    <h3>任务 Context{current ? ` · 修订 ${current.revision}` : ''}</h3>
    {error && <p role="alert" className="notice error">{error}</p>}
    {current && <>
      <form className="studio-automation" onSubmit={save}>
        {modules.map((item, index) => <fieldset className="studio-step context-step" key={index} disabled={pending}>
          <legend>模块 {index + 1}</legend>
          <label>模块标识<input value={item.id} required onChange={event => update(index, { id: event.target.value })} /></label>
          <label>来源<input value={item.source} required onChange={event => update(index, { source: event.target.value })} /></label>
          <label className="context-body">内容<textarea rows={3} value={item.body} required
            onChange={event => update(index, { body: event.target.value })} /></label>
          <label className="studio-checkbox"><input type="checkbox" checked={item.enabled} onChange={event => update(index, { enabled: event.target.checked })} />启用</label>
          <label className="studio-checkbox"><input type="checkbox" checked={item.required} onChange={event => update(index, { required: event.target.checked })} />纳入后必选</label>
          <button type="button" className="quiet" onClick={() => setModules(all => all.filter((_, position) => position !== index))}>移除模块</button>
        </fieldset>)}
        <div className="article-actions">
          <button type="button" className="quiet" disabled={pending || modules.length >= 16}
            onClick={() => setModules(all => [...all, { id: '', source: '本机配置', body: '', enabled: true, required: false }])}>添加模块</button>
          <button className="run-button" type="submit" disabled={pending}>保存 Context</button>
        </div>
      </form>
      {history.length > 1 && <div className="studio-automation">
        <label>历史修订 <select value={previous} disabled={pending}
          onChange={event => { setPrevious(event.target.value); setDiff(undefined); }}>
          <option value="">选择历史修订</option>
          {history.filter(item => item.revision !== current.revision).map(item =>
            <option key={item.revision} value={item.revision}>修订 {item.revision} {item.reason ?? ''}</option>)}
        </select></label>
        <div className="article-actions">
          <button type="button" className="quiet" disabled={pending || previous === ''}
            onClick={() => void run(async () => setDiff(await request<ContextDiff>(`${path}/diff?from=${previous}&to=${current.revision}`)))}>比较修订</button>
          <button type="button" className="quiet" disabled={pending || previous === ''}
            onClick={() => void run(async () => {
              await request(`${path}/restore`, json({ expectedRevision: current.revision, revision: Number(previous), reason: '网页恢复 Context' }));
              await load();
            })}>恢复选中修订</button>
        </div>
        {diff && <div className="studio-change">
          <p>修订 {diff.from} → {diff.to}</p>
          {diff.orderBefore.join() !== diff.orderAfter.join() && <p>顺序 {diff.orderBefore.join('、')} → {diff.orderAfter.join('、')}</p>}
          {!diff.changes.length && <p>模块内容相同。</p>}
          {diff.changes.map(change => <details key={change.id}>
            <summary>{change.id} · {change.before && change.after ? '已修改' : change.after ? '已添加' : '已移除'}</summary>
            {change.before && <><p>修订 {diff.from}</p><pre>{JSON.stringify(change.before, null, 2)}</pre></>}
            {change.after && <><p>修订 {diff.to}</p><pre>{JSON.stringify(change.after, null, 2)}</pre></>}
          </details>)}
        </div>}
      </div>}
    </>}
  </section>;
}
