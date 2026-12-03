import { useState } from 'react';
import type { FormEvent } from 'react';
import type { OverviewTask } from '../../src/contracts/overview.js';
import { readWorkbenchLayout, saveWorkbenchLayout, shortcutIds, workbenchShortcuts } from './workbench-layout.js';

export function WorkbenchSettings({ tasks, error, retry }: { tasks?: OverviewTask[]; error: string; retry: () => void }) {
  const [draft, setDraft] = useState(readWorkbenchLayout);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState('');
  const byId = new Map(tasks?.map(item => [item.id, item]));
  const shown = draft.tasks.filter(id => byId.has(id));
  const rows = [...shown.map(id => byId.get(id)!), ...(tasks ?? []).filter(item => !draft.tasks.includes(item.id))];

  function update(patch: Partial<typeof draft>) {
    setSaved(false);
    setSaveError('');
    setDraft(value => ({ ...value, ...patch }));
  }

  function move(id: string, offset: number) {
    const neighbor = shown[shown.indexOf(id) + offset];
    if (!neighbor) return;
    update({ tasks: draft.tasks.map(current => current === id ? neighbor : current === neighbor ? id : current) });
  }

  function save(event: FormEvent) {
    event.preventDefault();
    try {
      saveWorkbenchLayout(draft);
      setSaved(true);
      setSaveError('');
    } catch {
      setSaved(false);
      setSaveError('浏览器无法保存首页配置，请检查此站点的存储权限。');
    }
  }

  return <form className="workbench-settings" onSubmit={save}>
    <header className="overview-header workbench-header"><h1>首页配置</h1><a className="quiet workbench-settings-link" href="/">返回工作台</a></header>
    <div className="workbench-settings-grid">
      <section className="overview-panel" aria-labelledby="workbench-task-options">
        <header><h2 id="workbench-task-options">任务卡片</h2></header>
        {error && <p className="notice error" role="alert">{error}{' '}
          <button type="button" className="quiet workbench-retry" onClick={retry}>重新读取</button></p>}
        {!tasks && !error && <p className="workbench-settings-note" role="status">正在读取任务…</p>}
        {tasks && !tasks.length && <p className="workbench-settings-note">任务列表为空。</p>}
        <ul className="overview-list workbench-option-list">{rows.map(task => {
          const index = shown.indexOf(task.id);
          return <li key={task.id}>
            <label><input type="checkbox" checked={index !== -1} onChange={event => update({ tasks: event.target.checked
              ? [...draft.tasks, task.id] : draft.tasks.filter(id => id !== task.id) })} />{task.title}</label>
            {index !== -1 && <div className="workbench-order">
              <button type="button" className="quiet" disabled={index === 0} onClick={() => move(task.id, -1)} aria-label={'上移 ' + task.title}>上移</button>
              <button type="button" className="quiet" disabled={index === shown.length - 1} onClick={() => move(task.id, 1)} aria-label={'下移 ' + task.title}>下移</button>
            </div>}
          </li>;
        })}</ul>
      </section>
      <section className="overview-panel" aria-labelledby="workbench-tool-options">
        <header><h2 id="workbench-tool-options">工具和状态</h2></header>
        <ul className="overview-list workbench-option-list">
          {shortcutIds.map(id => <li key={id}><label><input type="checkbox" checked={draft.shortcuts.includes(id)}
            onChange={event => update({ shortcuts: event.target.checked ? [...draft.shortcuts, id] : draft.shortcuts.filter(value => value !== id) })} />
            {workbenchShortcuts[id].title}</label></li>)}
          <li><label><input type="checkbox" checked={draft.integrations}
            onChange={event => update({ integrations: event.target.checked })} />显示接入状态</label></li>
        </ul>
      </section>
    </div>
    <footer className="workbench-settings-actions">
      <button type="submit" className="run-button">保存布局</button>
      {saved && <span role="status">已保存首页配置。</span>}
      {saveError && <span role="alert">{saveError}</span>}
    </footer>
  </form>;
}
