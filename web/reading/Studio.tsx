import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { StudioSession, StudioTarget } from '../../src/contracts/studio.js';
import type { Run } from '../../src/contracts/control.js';
import { StudioReleases } from './StudioReleases.js';
import { StudioAutomation } from './StudioAutomation.js';
import { StudioEvolutionPlans } from './StudioEvolutionPlans.js';

type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
const sessionKey = 'doself.studio.active-session';
const mention = /(?:^|\s)@([^@\r\n]*)$/u;
const json = (body: unknown) => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
function rememberSession(id: string) {
  sessionStorage.setItem(sessionKey, id);
  const url = new URL(location.href);
  url.searchParams.set('session', id);
  history.replaceState({}, '', url);
}

export function Studio({ request, viewRun }: { request: Request; viewRun: (id: string) => void }) {
  const [active, setActive] = useState<StudioSession>();
  const [text, setText] = useState('');
  const [options, setOptions] = useState<StudioTarget[]>([]);
  const [optionsLoaded, setOptionsLoaded] = useState(false);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [developmentRun, setDevelopmentRun] = useState<string>();
  const [pollRun, setPollRun] = useState<string>();
  const [candidateRefresh, setCandidateRefresh] = useState(0);
  const [draftOpen, setDraftOpen] = useState(false);
  const [plansOpen, setPlansOpen] = useState(false);
  const [evolutionRefresh, setEvolutionRefresh] = useState(0);
  const partial = mention.exec(text);
  const query = partial?.[1];
  const fail = (failure: unknown) => setError(failure instanceof Error ? failure.message : '保存失败，请重试。');

  useEffect(() => {
    if (!pollRun) return;
    const controller = new AbortController();
    const tick = async () => {
      try {
        const { run } = await request<{ run: Run }>(`/api/v1/runs/${pollRun}`, { signal: controller.signal });
        if (controller.signal.aborted || !['succeeded', 'failed', 'cancelled', 'waiting_user'].includes(run.state)) return;
        setPollRun(undefined);
        if (run.state === 'succeeded') {
          setCandidateRefresh(value => value + 1);
          setStatus('候选已生成，打开评测后决定是否批准。');
        } else setError('本次候选生成未完成，请查看运行证据。');
      } catch (reason) {
        if (!controller.signal.aborted) { fail(reason); setPollRun(undefined); }
      }
    };
    const timer = window.setInterval(() => void tick(), 750);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [pollRun, request]);

  useEffect(() => {
    const linked = new URL(location.href).searchParams.get('session');
    const saved = linked && /^[a-f0-9-]{36}$/.test(linked) ? linked : sessionStorage.getItem(sessionKey);
    if (!saved) return;
    const controller = new AbortController();
    request<StudioSession>(`/api/v1/studio/sessions/${encodeURIComponent(saved)}`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setActive(value); })
      .catch(reason => { if (!controller.signal.aborted) fail(reason); });
    return () => controller.abort();
  }, [request]);

  useEffect(() => {
    if (query === undefined) return;
    const controller = new AbortController();
    request<{ items: StudioTarget[] }>(`/api/v1/studio/targets?q=${encodeURIComponent(query)}`, { signal: controller.signal })
      .then(result => {
        if (!controller.signal.aborted) {
          setOptions(result.items);
          setOptionsLoaded(true);
        }
      })
      .catch(reason => { if (!controller.signal.aborted) fail(reason); });
    return () => controller.abort();
  }, [query, request]);

  async function select(target: StudioTarget) {
    setPending(true);
    setError('');
    try {
      const next = await request<StudioSession>('/api/v1/studio/sessions',
        json({ taskId: target.taskId, baseRevision: target.baseRevision }));
      rememberSession(next.id);
      setActive(next);
      setText(text.replace(mention, '').trimEnd());
      setOptions([]);
      setStatus('');
      setDevelopmentRun(undefined);
      setDraftOpen(false);
    } catch (reason) {
      fail(reason);
    } finally {
      setPending(false);
    }
  }

  async function createDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setPending(true);
    setError('');
    try {
      const next = await request<StudioSession>('/api/v1/studio/drafts', json({
        taskId: data.get('taskId'), title: data.get('title'), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }));
      rememberSession(next.id);
      setActive(next);
      setText('');
      setDevelopmentRun(undefined);
      setDraftOpen(false);
    } catch (reason) { fail(reason); }
    finally { setPending(false); }
  }

  async function develop() {
    if (!active || pending || pollRun) return;
    setPending(true);
    setError('');
    try {
      const result = await request<{ run: Run }>(`/api/v1/studio/sessions/${active.id}/develop`, json({
        taskId: active.target.taskId, baseRevision: active.target.baseRevision, requestId: crypto.randomUUID(),
      }));
      setDevelopmentRun(result.run.id);
      setPollRun(result.run.id);
      setStatus('正在生成候选。');
    } catch (reason) { fail(reason); }
    finally { setPending(false); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!active || pending || !text.trim() || query !== undefined) return;
    setPending(true);
    setError('');
    try {
      const updated = await request<StudioSession>(`/api/v1/studio/sessions/${active.id}/messages`, json({
        taskId: active.target.taskId, baseRevision: active.target.baseRevision, requestId: crypto.randomUUID(), text,
      }));
      setActive(updated);
      setText('');
      setStatus('已保存修改请求。');
    } catch (reason) {
      fail(reason);
    } finally {
      setPending(false);
    }
  }

  return <section className="studio card" aria-label="任务工坊">
    <h2>{active ? `${active.target.baseRevision ? '正在修改' : '正在新建'} · ${active.target.title}` : '任务工坊'}</h2>
    <button type="button" className="quiet" disabled={pending || Boolean(pollRun)} onClick={() => setDraftOpen(value => !value)}>
      {draftOpen ? '关闭新建表单' : '新建自动化'}
    </button>
    <button type="button" className="quiet" aria-expanded={plansOpen} onClick={() => setPlansOpen(value => !value)}>改进计划</button>
    {plansOpen && <StudioEvolutionPlans request={request} onChange={() => setEvolutionRefresh(value => value + 1)} />}
    {draftOpen && <form className="studio-policy" onSubmit={createDraft}>
      <label htmlFor="studio-draft-title">任务名称</label>
      <input id="studio-draft-title" name="title" required maxLength={100} />
      <label htmlFor="studio-draft-id">任务标识</label>
      <input id="studio-draft-id" name="taskId" required pattern="[a-z][a-z0-9\-]{0,79}" placeholder="daily-review" />
      <button type="submit" className="run-button" disabled={pending}>创建草案</button>
    </form>}
    {active && <>
      <p className="studio-revision">任务 {active.target.taskId} · 基线修订 {active.target.baseRevision}
        {active.target.taskId === 'reading' && <> · <a href="/reading">最新一期 ↗</a></>}
      </p>
      <p className="studio-state">{active.status === 'model_ready' ? '可使用已配置的模型生成候选。' : '等待配置获准的模型。修改请求会保存在本机。'}</p>
      {active.messages.length > 0 && <ol className="studio-messages" aria-label="本次修改请求">
        {active.messages.map(message => <li key={message.id}>{message.text}</li>)}
      </ol>}
    </>}
    {error && <p role="alert" className="notice error">{error}</p>}
    <form className="studio-form" onSubmit={submit}>
      <label htmlFor="studio-message">修改请求</label>
      <textarea id="studio-message" value={text} maxLength={8000} rows={4}
        placeholder={active ? '描述这次想改什么' : '输入 @ 选择要修改的任务'}
        onChange={event => { setText(event.target.value); setOptions([]); setOptionsLoaded(false); }}
        onKeyDown={event => {
          if (query === undefined || event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') { event.preventDefault(); setText(text.replace(mention, '').trimEnd()); }
          if (event.key === 'Enter' && !event.shiftKey && options[0] && !pending) {
            event.preventDefault();
            void select(options[0]);
          }
        }} />
      {query !== undefined && <div className="studio-targets" aria-label="可修改任务">
        {options.length === 0 && <p>{optionsLoaded ? '没有匹配的任务' : '正在搜索可修改的任务…'}</p>}
        {options.map(target => <button key={target.taskId} type="button" disabled={pending || Boolean(pollRun)} onClick={() => void select(target)}>
          <strong>{target.title}</strong><span>{target.taskId} · 修订 {target.baseRevision}{target.enabled ? '' : ' · 已停用'}</span>
        </button>)}
      </div>}
      <button className="run-button" type="submit" disabled={!active || !text.trim() || pending || query !== undefined}>保存请求</button>
      {active?.status === 'model_ready' && <button type="button" className="quiet" disabled={pending || Boolean(pollRun) || !active.messages.length}
        onClick={() => void develop()}>用模型生成候选</button>}
      {developmentRun && <button type="button" className="quiet" onClick={() => viewRun(developmentRun)}>查看生成记录</button>}
      <span role="status">{status}</span>
    </form>
    {active?.target.taskId === 'reading' && <StudioReleases key={`${active.id}:${candidateRefresh}`} request={request} session={active} />}
    {active?.target.kind === 'automation' && <StudioAutomation key={`${active.id}:${candidateRefresh}`}
      request={request} session={active} viewRun={viewRun} evolutionRefresh={evolutionRefresh} />}
  </section>;
}
