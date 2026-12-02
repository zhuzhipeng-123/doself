import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { InteractionView, Reply } from '../../src/contracts/control.js';

type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
const stateLabels: Record<InteractionView['state'], string> = {
  open: '待回复', answered: '已回复', rejected: '已拒绝', expired: '已过期', cancelled: '已取消',
};

function Question({ item, request, refresh, viewRun }: {
  item: InteractionView; request: Request; refresh: () => Promise<void>; viewRun: (id: string) => void;
}) {
  const [value, setValue] = useState('');
  const [options, setOptions] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const lastRequest = useRef<{ key: string; id: string } | undefined>(undefined);
  const input = item.input;
  const expired = item.state === 'open' && Date.parse(item.expiresAt) <= Date.now();
  const state = expired ? 'expired' : item.state;
  const field = `reply-${item.id}`;

  async function send(answer: Reply['value']) {
    if (pending || state !== 'open') return;
    const key = JSON.stringify(answer);
    if (lastRequest.current?.key !== key) lastRequest.current = { key, id: crypto.randomUUID() };
    setPending(true);
    setError('');
    try {
      await request(`/api/v1/interactions/${encodeURIComponent(item.id)}/responses`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ responseId: lastRequest.current.id, value: answer, target: item.target }),
      });
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '回复失败');
    } finally {
      setPending(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (input?.kind === 'multiple') return void send(options);
    if (item.choices && value) {
      const legacy = item.choices[Number(value)];
      if (legacy !== undefined) void send(legacy);
      return;
    }
    if (input?.kind === 'number' || input?.kind === 'rating') return void send(Number(value));
    void send(value);
  }

  return <article className="inbox-question">
    <header><h3>{item.prompt ?? '需要回复的任务'}</h3><span className="studio-state">{stateLabels[state]}</span></header>
    {item.target && <p className="studio-state">
      产物 <code>{item.target.artifactId}</code>
      {item.target.itemKey && <> · 条目 <code>{item.target.itemKey}</code></>}
      {item.target.artifactRevision && <> · 修订 {item.target.artifactRevision}</>}
    </p>}
    {error && <p role="alert" className="notice error">{error}</p>}
    {state === 'open' && (input?.kind === 'approval' ? <div className="article-actions">
      <button type="button" className="run-button" disabled={pending} onClick={() => void send(true)}>同意</button>
      <button type="button" className="quiet" disabled={pending} onClick={() => void send(false)}>拒绝</button>
    </div> : <form className="studio-form" onSubmit={submit}>
      {input?.kind === 'multiple' ? <fieldset disabled={pending}>
        <legend>选择一项或多项</legend>
        {input.options.map(option => <label key={option.id}>
          <input type="checkbox" checked={options.includes(option.id)} onChange={event => {
            setOptions(event.target.checked ? [...options, option.id] : options.filter(id => id !== option.id));
          }} /> {option.label}
        </label>)}
      </fieldset> : <>
        <label htmlFor={field}>{input?.kind === 'rating' ? '评分（1–5）' : input?.kind === 'correction' ? '纠错内容' : '回复'}</label>
        {input?.kind === 'single' || item.choices ? <select id={field} value={value} onChange={event => setValue(event.target.value)} required>
          <option value="">请选择</option>
          {input?.kind === 'single' ? input.options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)
            : item.choices?.map((choice, index) => <option key={index} value={index}>{String(typeof choice === 'string' ? choice : JSON.stringify(choice))}</option>)}
        </select> : input?.kind === 'number' || input?.kind === 'rating' ?
          <input id={field} type="number" value={value} onChange={event => setValue(event.target.value)} required
            min={input.kind === 'number' ? input.min : 1} max={input.kind === 'number' ? input.max : 5}
            step={input.kind === 'number' ? 'any' : '1'} />
          : <textarea id={field} value={value} onChange={event => setValue(event.target.value)} maxLength={2000} rows={3} required />}
      </>}
      <button type="submit" className="run-button" disabled={pending || (input?.kind === 'multiple' && options.length === 0)}>提交回复</button>
    </form>)}
    <button type="button" className="quiet" onClick={() => viewRun(item.runId)}>查看关联运行</button>
  </article>;
}

export function Inbox({ request, viewRun }: { request: Request; viewRun: (id: string) => void }) {
  const [items, setItems] = useState<InteractionView[]>();
  const [error, setError] = useState('');
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const data = await request<{ items: InteractionView[] }>('/api/v1/interactions', { signal });
    if (!signal?.aborted) setItems(data.items);
  }, [request]);

  useEffect(() => {
    const controller = new AbortController();
    refresh(controller.signal).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '无法读取待答事项');
    });
    return () => controller.abort();
  }, [refresh]);

  return <section className="studio inbox" aria-label="待答事项">
    <h2>待答事项</h2>
    {error && <p role="alert" className="notice error">{error}</p>}
    {items?.length === 0 && <p className="studio-state">当前没有需要回复的任务。</p>}
    {items?.map(item => <Question key={item.id} item={item} request={request} refresh={refresh} viewRun={viewRun} />)}
  </section>;
}
