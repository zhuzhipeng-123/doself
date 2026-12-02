import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { DreamProposal, DreamSettings, DreamSettingsView } from '../../src/contracts/dream.js';
import type { Run } from '../../src/contracts/control.js';
import type { TaskSummary } from '../../src/contracts/tasks.js';

type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
const path = '/api/v1/dream';
const status = { pending: '待审', applied: '已应用', rejected: '已驳回', reverted: '已撤销' };

export function DreamReview({ request, viewRun }: { request: Request; viewRun: (id: string) => void }) {
  const [scope, setScope] = useState('reading');
  const [options, setOptions] = useState([{ id: 'reading', title: '阅读收藏' }]);
  useEffect(() => {
    const controller = new AbortController();
    request<{ items: TaskSummary[] }>('/api/v1/tasks', { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setOptions(result.items.filter(item => !item.task.id.startsWith('dream-'))
        .map(({ task, spec }) => ({ id: task.id, title: spec.title })));
    }).catch(() => undefined);
    return () => controller.abort();
  }, [request]);
  return <>
    <label className="memory-scope">整理作用域 <select value={scope} onChange={event => setScope(event.target.value)}>
      {options.map(option => <option value={option.id} key={option.id}>{option.title}</option>)}
      <option value="global">全局</option>
    </select></label>
    <ScopeReview key={scope} scope={scope} request={request} viewRun={viewRun} />
  </>;
}

function ScopeReview({ scope, request, viewRun }: { scope: string; request: Request; viewRun: (id: string) => void }) {
  const [items, setItems] = useState<DreamProposal[]>([]);
  const [configuration, setConfiguration] = useState<DreamSettingsView>();
  const [run, setRun] = useState<Run>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const query = `?scope=${encodeURIComponent(scope)}`;
  const refresh = useCallback(async () => {
    const [items, config] = await Promise.all([request<{ items: DreamProposal[] }>(path + query),
      request<DreamSettingsView>(`${path}/settings${query}`)]);
    setItems(items.items);
    setConfiguration(config);
  }, [request, query]);
  useEffect(() => { void refresh().catch(cause => setError(cause.message)); }, [refresh]);
  const runningId = run && ['queued', 'running'].includes(run.state) ? run.id : undefined;
  useEffect(() => {
    if (!runningId) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      request<{ run: Run }>(`/api/v1/runs/${runningId}`, { signal: controller.signal }).then(result => {
        if (controller.signal.aborted) return;
        setRun(result.run);
        if (!['queued', 'running'].includes(result.run.state)) {
          setMessage(result.run.state === 'succeeded' ? '记忆整理已完成。' : '本次整理需要查看运行证据。');
          return refresh();
        }
      }).catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    }, 900);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [runningId, request, refresh]);

  async function perform(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    try { await work(); await refresh(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '操作失败'); }
    finally { setBusy(false); }
  }

  function start() {
    void perform(async () => {
      const { run: started } = await request<{ run: Run }>(`${path}/runs${query}`, { method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() } });
      const { run: current } = await request<{ run: Run }>(`/api/v1/runs/${started.id}`);
      setRun(current);
      setMessage(current.state === 'succeeded' ? '记忆整理已完成。' : '整理运行已提交。');
    });
  }

  function saveSettings(settings: DreamSettings) {
    if (!configuration) return;
    void perform(async () => {
      setConfiguration(await request<DreamSettingsView>(`${path}/settings`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope, revision: configuration.revision, settings }) }));
      setMessage('整理设置已保存。');
    });
  }

  function decide(proposal: DreamProposal, action: 'approve' | 'reject' | 'undo', explanation?: string) {
    void perform(async () => {
      await request(`${path}/decisions`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: proposal.id, action, explanation }) });
      setMessage({ approve: '已应用对应记忆修订。', reject: '已保存驳回原因。', undo: '已恢复对应记忆。' }[action]);
    });
  }

  function reject(event: FormEvent<HTMLFormElement>, proposal: DreamProposal) {
    event.preventDefault();
    const reason = String(new FormData(event.currentTarget).get('reason') ?? '').trim();
    if (reason) decide(proposal, 'reject', reason);
  }

  return <section className="briefing-panel">
    <div className="briefing-toolbar"><h2>记忆整理</h2><button type="button" className="run-button"
      disabled={busy || Boolean(runningId) || !configuration?.settings.enabled}
      onClick={start}>运行整理</button></div>
    {configuration && <DreamSettingsForm key={configuration.revision} configuration={configuration} busy={busy} save={saveSettings} />}
    {error && <p role="alert" className="notice error">{error}</p>}
    {message && <p role="status">{message}</p>}
    {run && <button type="button" className="quiet" onClick={() => viewRun(run.id)}>查看整理运行</button>}
    {!items.length && <p className="empty">暂无整理候选。</p>}
    <div className="article-stack">{items.map(proposal => <article className="article memory-record" key={proposal.id}>
      <div className="article-meta"><span>{status[proposal.state]}</span><span>{proposal.risk === 'low' ? '低风险重复' : '需审阅'}</span>
        <span>{proposal.source === 'model' ? '模型提议' : '本机规则'}</span></div>
      <h3>{proposal.rationale}</h3>
      <p>{proposal.before}</p>
      <p>记忆修订 {proposal.baseRevision} · {proposal.after === 'corrected' ? '建议纠正' : '建议禁用'}</p>
      {proposal.replacement && <p className="memory-previous">拟议文本 {proposal.replacement}</p>}
      <small>来源 {proposal.sources.join(' · ')}</small>
      {proposal.explanation && <p>{proposal.explanation}</p>}
      <div className="article-actions">
        <button type="button" className="quiet" onClick={() => viewRun(proposal.runId)}>查看来源运行</button>
        {proposal.state === 'pending' && <button type="button" className="quiet" disabled={busy} onClick={() => decide(proposal, 'approve')}>
          {proposal.after === 'corrected' ? '批准纠正' : '批准禁用'}</button>}
        {proposal.state === 'applied' && <button type="button" className="quiet" disabled={busy} onClick={() => decide(proposal, 'undo')}>撤销</button>}
      </div>
      {proposal.state === 'pending' && <form className="studio-form memory-form" onSubmit={event => reject(event, proposal)}>
        <label>驳回原因<input name="reason" maxLength={1200} required /></label>
        <button type="submit" className="quiet" disabled={busy}>驳回</button>
      </form>}
    </article>)}</div>
  </section>;
}

function DreamSettingsForm({ configuration, busy, save }: { configuration: DreamSettingsView; busy: boolean; save: (value: DreamSettings) => void }) {
  const { settings, modelAvailable } = configuration;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const hour = String(data.get('hour') ?? '').trim();
    save({ enabled: data.has('enabled'), autoMerge: data.has('autoMerge'), useModel: modelAvailable && data.has('useModel'),
      dailyHour: hour === '' ? null : Number(hour), timezone: String(data.get('timezone')), days: Number(data.get('days')),
      limit: Number(data.get('limit')) });
  }
  return <details className="evidence">
    <summary>整理设置 · {settings.enabled ? '已启用' : '已停用'}</summary>
    <form className="studio-form memory-form" onSubmit={submit}>
      <label><input type="checkbox" name="enabled" defaultChecked={settings.enabled} /> 启用此作用域</label>
      <label><input type="checkbox" name="autoMerge" defaultChecked={settings.autoMerge} /> 自动禁用已有完整来源的重复记忆</label>
      <label><input type="checkbox" name="useModel" defaultChecked={settings.useModel} disabled={!modelAvailable} /> 使用获准模型提出审阅建议</label>
      {!modelAvailable && <p className="studio-state">当前作用域没有模型授权。</p>}
      <label>每日运行小时，留空则手动运行<input name="hour" type="number" min={0} max={23} defaultValue={settings.dailyHour ?? ''} /></label>
      <label>时区<input name="timezone" defaultValue={settings.timezone} required /></label>
      <label>历史天数<input name="days" type="number" min={1} max={180} defaultValue={settings.days} required /></label>
      <label>每轮最多读取记忆条数<input name="limit" type="number" min={1} max={60} defaultValue={settings.limit} required /></label>
      <button type="submit" className="quiet" disabled={busy}>保存设置</button>
    </form>
  </details>;
}
