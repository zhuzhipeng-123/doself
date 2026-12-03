import type { ChannelPort } from './channel.js';
import type { Run, TaskSpec } from './control.js';

export type OverviewRun = Pick<Run, 'id' | 'taskId' | 'revision' | 'state' | 'createdAt'> & { title: string };
export type OverviewTask = {
  id: string; title: string; kind: TaskSpec['kind']; revision: number;
  readiness: 'enabled' | 'disabled' | 'module-unavailable' | 'isolation-unavailable' | 'model-unconfigured';
  latest?: OverviewRun;
};

export type WorkspaceOverview = {
  mode: 'local' | 'preview';
  tasks: OverviewTask[];
  recent: OverviewRun[];
  active: number;
  waiting: number;
  failures: number;
  reading: { articles: number; saved: number; later: number; updatedAt: string | null };
  channels: ReturnType<ChannelPort['status']>['runtimes'];
  dsh: { availability: 'installed' | 'missing' | 'incompatible'; version?: string; selectedFor: string[] };
  agnes: { configuredFor: string[]; credentialReady: boolean };
  deepseek: { configuredFor: string[]; credentialReady: boolean };
};
