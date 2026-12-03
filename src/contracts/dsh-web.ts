export type DshWebStatus = { state: 'stopped' | 'starting' | 'ready' | 'missing' | 'failed'; url?: string };
export interface DshWebPort {
  origin: string;
  status(): Promise<DshWebStatus>;
  start(): Promise<DshWebStatus>;
  close(): Promise<void>;
}
