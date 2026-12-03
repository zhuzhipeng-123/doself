import { useState } from 'react';
import type { FormEvent } from 'react';
import type { RunFeedback as Entry } from '../../src/contracts/evolution.js';

type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
const kinds = { positive: '有用', negative: '需要改进', correction: '需要纠正' } as const;

export function RunFeedback({ runId, current, request }: { runId: string; current: Entry | null; request: Request }) {
  const [saved, setSaved] = useState(current);
  const [editing, setEditing] = useState(!current);
  const [kind, setKind] = useState<Entry['kind']>(current?.kind ?? 'negative');
  const [note, setNote] = useState(current?.note ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await request<Entry>(`/api/v1/runs/${runId}/feedback`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: crypto.randomUUID(), kind, note: note.trim() || undefined }) });
      setSaved(result);
      setEditing(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存反馈失败');
    } finally { setBusy(false); }
  }

  return <details>
    <summary>运行反馈{saved ? ` · ${kinds[saved.kind]}` : ''}</summary>
    {!editing && saved && <>
      <p role="status">已保存 · {kinds[saved.kind]}</p>
      {saved.note && <p>{saved.note}</p>}
      <button type="button" className="quiet" onClick={() => setEditing(true)}>更新反馈</button>
    </>}
    {editing && <form onSubmit={save} className="studio-form task-editor">
      <label>反馈类型 <select value={kind} onChange={event => setKind(event.target.value as Entry['kind'])}>
        {Object.entries(kinds).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label>备注（可选） <textarea value={note} maxLength={1000} onChange={event => setNote(event.target.value)} /></label>
      {error && <p role="alert" className="notice error">{error}</p>}
      <button type="submit" className="quiet" disabled={busy}>保存反馈</button>
    </form>}
  </details>;
}
