import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { providerNames } from '../../src/contracts/models.js';
import type { ModelProvider, ProviderReadiness, TaskModelPolicy } from '../../src/contracts/models.js';

type Request = <T>(path: string, options?: RequestInit) => Promise<T>;

export function TaskModelSettings({ taskId, hasModelStep, request, onSaved }: {
  taskId: string; hasModelStep: boolean; request: Request; onSaved: () => Promise<void>;
}) {
  const [policy, setPolicy] = useState<TaskModelPolicy>();
  const [providers, setProviders] = useState<ProviderReadiness[]>([]);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const path = `/api/v1/tasks/${taskId}/models`;
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    void Promise.all([request<TaskModelPolicy>(path, options),
      request<{ providers: ProviderReadiness[] }>('/api/v1/models', options)]).then(([value, catalog]) => {
      if (!controller.signal.aborted) { setPolicy(value); setProviders(catalog.providers); }
    }).catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [path, request]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!policy) return;
    setSaving(true); setError(''); setStatus('');
    try {
      setPolicy(await request<TaskModelPolicy>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(policy) }));
      await onSaved();
      setStatus('已保存模型设置。');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '模型设置保存失败'); }
    finally { setSaving(false); }
  }

  return <section className="task-model-settings" aria-label="任务模型设置">
    {error && <p role="alert" className="notice error">{error}</p>}
    {!policy && !error && <p role="status">正在读取模型设置…</p>}
    {policy && <form className="studio-form task-editor" onSubmit={save}>
      <fieldset disabled={saving}>
        <legend>允许使用的供应商和模型</legend>
        {providers.map(({ provider, models, credentialReady }) => {
          const enabled = policy.allowed.includes(provider);
          const selected = policy.models?.[provider] ?? models;
          return <div key={provider}>
            <label className="studio-checkbox"><input type="checkbox" checked={enabled} onChange={event => {
              const allowed = event.target.checked ? [...policy.allowed, provider] : policy.allowed.filter(value => value !== provider);
              setPolicy(policy.preferred === provider && !event.target.checked
                ? { ...policy, allowed, preferred: null, preferredModel: undefined } : { ...policy, allowed });
            }} /> {providerNames[provider]} · {models.length ? credentialReady ? '有凭证' : '缺少凭证' : '待配置'}</label>
            {enabled && models.map(model => <label className="studio-checkbox task-model-option" key={model}>
              <input type="checkbox" checked={selected.includes(model)} onChange={event => {
                const next = event.target.checked ? [...selected, model] : selected.filter(value => value !== model);
                const removed = policy.preferred === provider && policy.preferredModel === model && !event.target.checked;
                setPolicy({ ...policy, models: { ...policy.models, [provider]: next },
                  preferred: removed ? null : policy.preferred, preferredModel: removed ? undefined : policy.preferredModel });
              }} /> {model}
            </label>)}
          </div>;
        })}
      </fieldset>
      <label>首选模型 <select disabled={saving} value={policy.preferred ?
        `${policy.preferred}:${policy.preferredModel ?? ''}` : ''} onChange={event => {
        const [provider, ...name] = event.target.value.split(':');
        setPolicy({ ...policy, preferred: (provider || null) as ModelProvider | null, preferredModel: name.join(':') || undefined });
      }}>
        <option value="">按调用频率与系统默认选</option>
        {providers.filter(item => policy.allowed.includes(item.provider)).map(({ provider, models }) =>
          <optgroup key={provider} label={providerNames[provider]}>
            <option value={`${provider}:`}>{providerNames[provider]} · 允许的模型</option>
            {models.filter(model => policy.models?.[provider]?.includes(model) ?? true).map(model =>
              <option key={model} value={`${provider}:${model}`}>{model}</option>)}
          </optgroup>)}
      </select></label>
      <label>调用频率 <select disabled={saving} value={policy.frequency} onChange={event =>
        setPolicy({ ...policy, frequency: event.target.value as TaskModelPolicy['frequency'] })}>
        <option value="normal">常规</option><option value="high">高频 · 优先 DeepSeek</option><option value="low">低频 · 优先 Agnes AI</option>
      </select></label>
      {!hasModelStep && <p className="studio-state">此任务当前是确定性流程，运行时模型调用为零。模型设置用于以后加入的推理步骤。</p>}
      {status && <p role="status">{status}</p>}
      <button className="quiet" type="submit" disabled={saving}>保存模型设置</button>
    </form>}
  </section>;
}
