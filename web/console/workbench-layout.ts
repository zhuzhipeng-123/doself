const storageKey = 'doself.workspace-layout.v1';

export const workbenchShortcuts = {
  dsh: { title: 'DSH 工作区', path: '/dsh', label: '打开 DSH' },
  memory: { title: '记忆', path: '/?view=memory', label: '打开记忆' },
} as const;
type Shortcut = keyof typeof workbenchShortcuts;
export const shortcutIds = Object.keys(workbenchShortcuts) as Shortcut[];

export type WorkbenchLayout = { tasks: string[]; integrations: boolean; shortcuts: Shortcut[] };

export function readWorkbenchLayout(): WorkbenchLayout {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (value && typeof value === 'object' && 'tasks' in value && Array.isArray(value.tasks) &&
        value.tasks.every(item => typeof item === 'string') && 'integrations' in value && typeof value.integrations === 'boolean') {
      const shortcuts = 'shortcuts' in value && Array.isArray(value.shortcuts) ? value.shortcuts : [];
      return { tasks: [...new Set<string>(value.tasks)], integrations: value.integrations,
        shortcuts: [...new Set(shortcuts.filter((id): id is Shortcut => typeof id === 'string' && Object.hasOwn(workbenchShortcuts, id)))] };
    }
  } catch { /* Readable defaults also work when browser storage is unavailable. */ }
  return { tasks: ['reading', 'model-offers'], integrations: true, shortcuts: [] };
}

export function saveWorkbenchLayout(layout: WorkbenchLayout) {
  localStorage.setItem(storageKey, JSON.stringify(layout));
}
