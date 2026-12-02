import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { MemoryChange, MemoryClaim, MemoryRevision } from '../../src/contracts/memory.js';
import type { TaskSummary } from '../../src/contracts/tasks.js';

type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
const labels = { explicit: '明示事实', observation: '观察', inference: '推断', hypothesis: '待证假设' };
const states = { active: '已生效', disabled: '已禁用', deleted: '已移除' };

export function Memory({ request }: { request: Request }) {
  const [scope, setScope] = useState('reading');
  const [tasks, setTasks] = useState<Array<{ id: string; title: string }>>([{ id: 'reading', title: '阅读收藏' }]);
  useEffect(() => {
    const controller = new AbortController();
    request<{ items: TaskSummary[] }>('/api/v1/tasks', { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setTasks(result.items.map(value => ({ id: value.task.id, title: value.spec.title })));
    }).catch(() => undefined);
    return () => controller.abort();
  }, [request]);
  return <>
    <h2>记忆</h2>
    <label className="memory-scope">作用域 <select value={scope} onChange={event => setScope(event.target.value)}>
      <option value="global">全局</option>
      {tasks.map(task => <option value={task.id} key={task.id}>{task.title}</option>)}
    </select></label>
    <MemoryScope key={scope} scope={scope} request={request} />
  </>;
}

function MemoryScope({ scope, request }: { scope: string; request: Request }) {
  const path = `/api/v1/memory/${encodeURIComponent(scope)}`;
  const [items, setItems] = useState<MemoryRevision[]>();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<MemoryRevision>();
  const [previous, setPrevious] = useState<MemoryRevision>();
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const signal = new AbortController();
    request<{ items: MemoryRevision[] }>(path, { signal: signal.signal })
      .then(result => { if (!signal.signal.aborted) setItems(result.items); })
      .catch(cause => { if (!signal.signal.aborted) setError(cause.message); });
    return () => signal.abort();
  }, [path, request]);

  async function change(input: MemoryChange) {
    setPending(true);
    setError('');
    try {
      const revised = await request<MemoryRevision>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input) });
      setItems(current => [revised, ...(current ?? []).filter(item => item.id !== revised.id)]);
      setSelected(revised);
      setPrevious(undefined);
      setEditing(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '更新失败');
    } finally {
      setPending(false);
    }
  }

  async function inspect(item: MemoryRevision, revision: number) {
    setPending(true);
    setError('');
    try {
      setPrevious(await request<MemoryRevision>(`${path}/${item.id}/revisions/${revision}`));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法读取旧修订');
    } finally {
      setPending(false);
    }
  }

  function changeSelected(item?: MemoryRevision) {
    setSelected(item);
    setPrevious(undefined);
    setEditing(!item);
  }

  const matching = items?.filter(item => item.body.toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="memory-panel">
    <div className="link-form">
      <input aria-label="搜索记忆" placeholder="搜索记忆正文" value={query} onChange={event => setQuery(event.target.value)} />
      <button type="button" className="quiet" disabled={pending} onClick={() => changeSelected()}>添加记忆</button>
    </div>
    {error && <p role="alert" className="notice error">{error}</p>}
    {!items && !error && <p className="empty">正在读取记忆…</p>}
    {matching?.length === 0 && <p className="empty">没有匹配的记忆。</p>}
    {matching?.map(item => <button type="button" className="run-row" key={item.id} disabled={pending}
      aria-expanded={selected?.id === item.id} onClick={() => changeSelected(item)}>
      <span>{item.body.slice(0, 75)}</span><span>{states[item.status]} · 修订 {item.revision}</span>
    </button>)}
    {editing ? <ClaimForm key={selected?.id ?? 'new'} item={selected} disabled={pending} save={claim => void change(selected
      ? { action: 'correct', id: selected.id, baseRevision: selected.revision, claim } : { action: 'add', claim })} /> : selected &&
      <section className="evidence memory-record">
        <h3>当前修订 {selected.revision} · {labels[selected.kind]}</h3>
        <p>{selected.body}</p>
        <small>来源 {selected.sources.join(' · ')}</small>
        <div className="article-actions">
          {selected.status !== 'deleted' && <>
            <button type="button" className="quiet" disabled={pending} onClick={() => setEditing(true)}>纠正</button>
            {selected.status === 'active' && <button type="button" className="quiet" disabled={pending}
              onClick={() => void change({ action: 'disable', id: selected.id, baseRevision: selected.revision })}>禁用</button>}
            <button type="button" className="quiet" disabled={pending}
              onClick={() => void change({ action: 'delete', id: selected.id, baseRevision: selected.revision })}>移除</button>
          </>}
          {selected.revision > 1 && <button type="button" className="quiet" disabled={pending}
            onClick={() => void inspect(selected, selected.revision - 1)}>比较上一修订</button>}
        </div>
        {previous && <section className="memory-previous">
          <h4>修订 {previous.revision} · {states[previous.status]} · {labels[previous.kind]}</h4>
          <p>{previous.body}</p>
          <small>来源 {previous.sources.join(' · ')}</small>
          <div className="article-actions">
            {previous.revision > 1 && <button type="button" className="quiet" disabled={pending}
              onClick={() => void inspect(selected, previous.revision - 1)}>更早修订</button>}
            <button type="button" className="quiet" disabled={pending}
              onClick={() => void change({ action: 'restore', id: selected.id, baseRevision: selected.revision,
                revision: previous.revision })}>恢复此修订</button>
          </div>
        </section>}
      </section>}
  </div>;
}

function ClaimForm({ item, disabled, save }: { item?: MemoryRevision; disabled: boolean; save: (claim: MemoryClaim) => void }) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const source = String(data.get('source')).trim();
    const sources = [...new Set([...(item?.sources ?? []), source])];
    if (source) save({ kind: 'explicit', body: String(data.get('body')), sources });
  }
  return <form className="studio-form memory-form" onSubmit={submit}>
    <label>记忆正文<textarea name="body" required maxLength={16_000} defaultValue={item?.body} /></label>
    <label>来源引用<input name="source" required maxLength={200} placeholder="例如运行 ID 或反馈记录 ID" /></label>
    <button type="submit" className="run-button" disabled={disabled}>保存{item ? '纠正' : '记忆'}</button>
  </form>;
}
