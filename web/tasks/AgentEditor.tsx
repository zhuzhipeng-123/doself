import type { FormEvent } from 'react';
import type { AgentCreate, AgentSettings } from '../../src/contracts/agent-task.js';

export function AgentEditor({ initial, busy, save, cancel }: { initial?: AgentCreate; busy: boolean;
  save: (values: AgentCreate) => void; cancel: () => void }) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const harness = String(form.get('harness') ?? '') as AgentSettings['harness'];
    save({ taskId: initial?.taskId ?? String(form.get('taskId')), title: String(form.get('title')),
      instruction: String(form.get('instruction')), harness: harness || undefined });
  }
  return <form onSubmit={submit} className="studio-form task-editor">
    {!initial && <label>任务编号 <input name="taskId" required pattern="[a-z][a-z0-9\-]{0,79}" maxLength={80}
      placeholder="article-summary" /></label>}
    <label>任务名称 <input name="title" required maxLength={100} defaultValue={initial?.title} /></label>
    <label>任务指令 <textarea name="instruction" required rows={4} maxLength={2400} defaultValue={initial?.instruction} /></label>
    <label>运行方式 <select name="harness" defaultValue={initial?.harness ?? ''}>
      <option value="">跟随本机设置</option><option value="direct">直接调用</option>
      <option value="dsh">DSH</option><option value="codex">Codex</option>
    </select></label>
    <p className="studio-state">任务获得本机模型授权后，运行时会把这段指令发送给配置的模型。</p>
    <div className="article-actions">
      <button type="submit" className="quiet" disabled={busy}>保存 Agent 任务</button>
      <button type="button" className="quiet" disabled={busy} onClick={cancel}>取消</button>
    </div>
  </form>;
}
