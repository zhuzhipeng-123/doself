import { useEffect, useState } from 'react';
import type { EvolutionPlanSummary } from '../../src/contracts/evolution.js';

const route = '/api/v1/evolution/plans';

export function StudioEvolutionPlans({ request, onChange }: {
  request: <T>(path: string, options?: RequestInit) => Promise<T>;
  onChange: () => void;
}) {
  const [plans, setPlans] = useState<EvolutionPlanSummary[]>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  const report = (reason: unknown) => setError(reason instanceof Error ? reason.message : '暂时无法读取或保存改进计划。');

  useEffect(() => {
    const controller = new AbortController();
    request<{ items: EvolutionPlanSummary[] }>(route, { signal: controller.signal })
      .then(({ items }) => { if (!controller.signal.aborted) setPlans(items); })
      .catch(reason => { if (!controller.signal.aborted) report(reason); });
    return () => controller.abort();
  }, [reload, request]);

  async function toggle(plan: EvolutionPlanSummary) {
    setPending(true);
    try {
      const next = await request<EvolutionPlanSummary>(`${route}/${encodeURIComponent(plan.taskId)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: plan.revision, enabled: !plan.enabled }),
      });
      setPlans(items => items?.map(item => item.taskId === next.taskId ? next : item));
      onChange();
    } catch (reason) {
      report(reason);
    } finally {
      setPending(false);
    }
  }

  return <section className="studio-policy" aria-label="已登记的改进计划">
    {error && <>
      <p role="alert">{error}</p>
      <button type="button" className="quiet" onClick={() => {
        setError(''); setPlans(undefined); setReload(value => value + 1); onChange();
      }}>重新加载计划</button>
    </>}
    {!error && !plans && <p role="status">正在加载改进计划…</p>}
    {!error && plans?.length === 0 && <p>暂无已登记的改进计划。</p>}
    {plans && plans.length > 0 && <ul>
      {plans.map(plan => <li key={plan.taskId}>
        <strong>{plan.title}</strong> · {plan.taskId} · 计划修订 {plan.revision} · {plan.enabled ? '已启用' : '已停用'}
        {' '}<button type="button" className="quiet" aria-label={`${plan.enabled ? '停用' : '启用'}${plan.title}的改进计划`}
          disabled={pending || Boolean(error)} onClick={() => void toggle(plan)}>{plan.enabled ? '停用' : '启用'}</button>
      </li>)}
    </ul>}
  </section>;
}
