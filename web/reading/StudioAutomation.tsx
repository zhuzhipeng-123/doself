import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { AutomationPlan, AutomationStep } from '../../src/contracts/automation.js';
import type { StudioAutomationChange, StudioRelease, StudioSession } from '../../src/contracts/studio.js';
import type { EvolutionEvidenceView } from '../../src/contracts/evolution.js';

type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
type Operation = AutomationStep['capability'];
type Step = { id: string; capability: Operation; field: string; value: string; count: string };
type Change = StudioAutomationChange & { evolution: { required: boolean; stale: boolean; evidence: EvolutionEvidenceView | null } };

const operations: ReadonlyArray<{ id: Operation; label: string }> = [
  { id: 'json-list.filter@1', label: '按值过滤' }, { id: 'json-list.project@1', label: '选取字段' },
  { id: 'json-list.limit@1', label: '限制条数' },
];
const json = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const defaultStep = (): Step => ({ id: crypto.randomUUID(), capability: 'json-list.limit@1', field: '', value: '', count: '5' });

function fromPlan(step: AutomationStep): Step {
  const initial = { ...defaultStep(), capability: step.capability };
  switch (step.capability) {
    case 'json-list.filter@1': return { ...initial, field: step.field, value: JSON.stringify(step.equals) };
    case 'json-list.project@1': return { ...initial, field: step.fields.join(', ') };
    case 'json-list.limit@1': return { ...initial, count: String(step.count) };
  }
}

function toPlan(step: Step) {
  switch (step.capability) {
    case 'json-list.filter@1': return { capability: step.capability, field: step.field.trim(), equals: JSON.parse(step.value) as unknown };
    case 'json-list.project@1': return { capability: step.capability, fields: step.field.split(/[,，]/u).map(value => value.trim()) };
    case 'json-list.limit@1': return { capability: step.capability, count: Number(step.count) };
  }
}

export function StudioAutomation({ request, session, viewRun, evolutionRefresh }: {
  request: Request; session: StudioSession; viewRun(id: string): void; evolutionRefresh: number;
}) {
  const [changes, setChanges] = useState<Change[]>([]);
  const [items, setItems] = useState('[]');
  const [steps, setSteps] = useState<Step[]>(() => [defaultStep()]);
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const path = `/api/v1/studio/sessions/${session.id}`;
  const load = useCallback(async (signal?: AbortSignal) => {
    const response = await request<{ items: Change[] }>(`${path}/candidates`, { signal });
    if (!signal?.aborted) setChanges(response.items);
  }, [path, request]);
  useEffect(() => {
    const controller = new AbortController();
    request<{ plan: AutomationPlan | null }>(`${path}/plan`, { signal: controller.signal })
      .then(({ plan }) => {
        if (controller.signal.aborted) return;
        if (plan) { setItems(JSON.stringify(plan.items, null, 2)); setSteps(plan.steps.map(fromPlan)); }
        setLoading(false);
      }).catch(reason => {
        if (!controller.signal.aborted) { setError(reason instanceof Error ? reason.message : '无法加载自动化'); setLoading(false); }
      });
    return () => controller.abort();
  }, [path, request]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '无法加载自动化候选');
    });
    return () => controller.abort();
  }, [load, evolutionRefresh]);

  async function submit(work: () => Promise<unknown>) {
    setPending(true);
    setError('');
    try { await work(); await load(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : '操作失败'); }
    finally { setPending(false); }
  }

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit(async () => {
      let plan: unknown;
      try { plan = { items: JSON.parse(items) as unknown, steps: steps.map(toPlan) }; }
      catch { throw new Error('记录和过滤值需要使用有效 JSON。'); }
      return request(`${path}/candidates`, json(plan));
    });
  }

  function decide(candidate: StudioAutomationChange, action: StudioRelease['operation']) {
    void submit(() => request(`/api/v1/changes/${candidate.id}/${action}`, json({ expectedRevision: candidate.activeRevision,
      candidateDigest: candidate.digest, evidenceRef: candidate.evaluation.ref })));
  }

  function update(id: string, patch: Partial<Step>) {
    setSteps(current => current.map(step => step.id === id ? { ...step, ...patch } : step));
  }

  const stale = changes.some(change => change.activeRevision !== session.target.baseRevision);
  return <section className="studio-release" aria-label="自动化候选">
    <h3>自动化候选</h3>
    {error && <p className="notice error" role="alert">{error}</p>}
    {!stale && <form className="studio-automation" onSubmit={prepare}>
      <label htmlFor="studio-automation-items">输入记录（JSON）</label>
      <textarea id="studio-automation-items" rows={4} value={items} onChange={event => setItems(event.target.value)}
        placeholder={'[{"title":"示例","active":true}]'} disabled={pending || loading} />
      {steps.map((step, index) => <fieldset className="studio-step" key={step.id} disabled={pending || loading}>
        <legend>步骤 {index + 1}</legend>
        <label>操作<select value={step.capability} onChange={event => update(step.id, { capability: event.target.value as Operation })}>
          {operations.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select></label>
        {step.capability === 'json-list.limit@1' ? <label>最大条数
          <input type="number" min={1} max={96} required value={step.count} onChange={event => update(step.id, { count: event.target.value })} />
        </label> : <label>{step.capability === 'json-list.project@1' ? '字段列表（逗号分隔）' : '字段'}
          <input required value={step.field} onChange={event => update(step.id, { field: event.target.value })} />
        </label>}
        {step.capability === 'json-list.filter@1' && <label>匹配值（JSON）
          <input required value={step.value} placeholder={'true 或 "文字"'} onChange={event => update(step.id, { value: event.target.value })} />
        </label>}
        {steps.length > 1 && <button type="button" className="quiet" onClick={() => setSteps(current => current.filter(value => value.id !== step.id))}>
          移除此步骤
        </button>}
      </fieldset>)}
      <div className="article-actions">
        <button type="button" className="quiet" disabled={pending || loading || steps.length >= 12}
          onClick={() => setSteps(current => [...current, defaultStep()])}>添加步骤</button>
        <button type="submit" className="run-button" disabled={pending || loading}>评测候选</button>
      </div>
    </form>}
    {stale && <p className="studio-state">要继续修改，请用 @ 重新选择当前修订。</p>}
    {changes.map(change => {
      const published = change.releases.find(release => release.operation === 'approve');
      const rollback = change.releases.find(release => release.operation === 'rollback');
      const evolutionEvidence = change.evolution.evidence;
      const independent = evolutionEvidence?.report;
      return <article className="studio-change" key={change.id}>
        <p className="studio-result">{rollback ? `已回退 · 修订 ${rollback.revision}` : published ? `已发布 · 修订 ${published.revision}`
          : change.activeRevision !== change.baseRevision ? '基线已变化' : change.evaluation.passed ? '评测通过 · 待批准' : '评测失败'}</p>
        <p>输入记录 {change.baseline?.items.length ?? 0} → {change.proposed.items.length} 条</p>
        <details>
          <summary>查看计划差异和评测</summary>
          {change.baseline && <><p>原计划</p><pre>{JSON.stringify(change.baseline.steps, null, 2)}</pre></>}
          <p>候选计划</p><pre>{JSON.stringify(change.proposed.steps, null, 2)}</pre>
          <ul>{change.evaluation.cases.map(sample => <li key={sample.name}>
            {sample.name} · {sample.passed ? '通过' : '失败'} · {sample.baseline.length} → {sample.proposed.length} 条
          </li>)}</ul>
          <p className="studio-state">候选摘要 <code>{change.digest}</code></p>
          <p className="studio-state">评测摘要 <code>{change.evaluation.ref}</code></p>
        </details>
        {independent && <details>
          <summary>{change.evolution.stale ? '独立进化证据已过期' : independent.passed ? '独立进化评测通过' : '独立进化评测失败'}</summary>
          <p>评测摘要 <code>{independent.digest}</code></p>
          <ul>{evolutionEvidence.sources.map(source => <li key={source.runId}>
            <button className="quiet" type="button" onClick={() => viewRun(source.runId)}>查看来源运行</button>{' '}
            {source.feedback?.kind === 'negative' ? '需要改进' : source.feedback?.kind === 'correction' ? '需要纠正'
              : source.outcome === 'failed' ? '运行失败' : '运行已完成'}
          </li>)}</ul>
          <ul>{independent.tasks.map(sample => <li key={`${sample.taskId}:${sample.split}`}>
            {sample.split === 'replay' ? '历史回放' : '留出验证'} · 基线 {sample.baselineMatches}/{sample.sampleCount} ·
            候选 {sample.candidateMatches}/{sample.sampleCount}
          </li>)}</ul>
        </details>}
        {!published && change.evolution.stale && <p className="studio-state">进化规则已更新，请重新准备候选。</p>}
        {!published && !change.evolution.stale && change.evaluation.passed && change.activeRevision === change.baseRevision && <>
          {change.evolution.required && !independent && <button type="button" className="quiet" disabled={pending}
            onClick={() => void submit(() => request(`/api/v1/evolution/candidates/${change.id}/evaluate`, { method: 'POST' }))}>运行独立进化评测</button>}
          {(!change.evolution.required || independent?.passed) &&
            <button type="button" className="run-button" disabled={pending} onClick={() => decide(change, 'approve')}>批准发布</button>}
        </>}
        {published && !rollback && published.revision === change.activeRevision &&
          <button type="button" className="quiet" disabled={pending} onClick={() => decide(change, 'rollback')}>回退到发布前</button>}
      </article>;
    })}
  </section>;
}
