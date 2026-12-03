import type { Run } from '../../src/contracts/control.js';
import type { RunEvent } from '../../src/contracts/index.js';

const origins: Record<RunEvent['origin'], string> = {
  process: '本机进程', harness: 'Harness', provider: '供应商', user: '用户', system: '系统', agent_report: 'Agent 自述',
};
const stepKinds = { deterministic: '固定步骤', model: '模型', harness: 'Harness' };

export function RunTrace({ run, events }: { run: Run; events: RunEvent[] }) {
  const observed = new Set(events.filter(event =>
    (((event.type === 'tool.started' || event.type === 'tool.exited' || event.type === 'skill.loaded') &&
      (event.origin === 'process' || event.origin === 'harness')) ||
      (event.type === 'harness.completed' && event.origin === 'harness') ||
      (event.type === 'run.effect_confirmed' && event.origin === 'provider')) &&
    typeof event.data.capabilityId === 'string').map(event => event.data.capabilityId));

  return <>
    <details>
      <summary>运行配置 · 修订 {run.revision}</summary>
      <dl>
        <dt>任务</dt><dd>{run.bindings.title}</dd>
        <dt>类型</dt><dd>{run.bindings.kind === 'automation' ? '自动化' : 'Agent'}</dd>
        <dt>时区</dt><dd>{run.bindings.timezone}</dd>
        <dt>模型调用上限</dt><dd>{run.bindings.modelBudget}</dd>
      </dl>
      <ol className="events">{run.bindings.steps.map(step => <li key={step.id}>
        <code>{step.capability}</code> · {stepKinds[step.kind]} · 已配置 · {observed.has(step.capability) ? '有执行记录' : '实际使用未知'}
      </li>)}</ol>
    </details>
    <details>
      <summary>实际轨迹与自述 · {events.length}</summary>
      <ol className="events">{events.map(event => <li key={event.eventId}>
        <span>{event.seq} · {origins[event.origin]} · </span><code>{event.type}</code>
        {event.evidenceRef && <div>证据 <code>{event.evidenceRef}</code></div>}
        <pre>{JSON.stringify(event.data, null, 2)}</pre>
      </li>)}</ol>
    </details>
  </>;
}
