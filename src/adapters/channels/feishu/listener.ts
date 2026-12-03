import type { ChannelRuntime } from '../../../contracts/channel.js';
import type { ChannelSpool } from '../spool.js';
import { feishuCommand, feishuRoute } from './inbound.js';
import type { FeishuBinding } from './inbound.js';

interface FeishuSocket {
  start(receive: (event: unknown) => void): Promise<unknown>;
  close(): void;
  state(): string;
}

export function feishuListener(binding: FeishuBinding, socket: FeishuSocket,
                               spool: Pick<ChannelSpool, 'saveInbound'>, signal: AbortSignal) {
  const route = feishuRoute(binding);
  let listening = false;
  let starting: Promise<void> | undefined;
  let credentialRejected = false;
  let spoolProblem = false;
  let lastInboundAt: string | undefined;

  function receive(event: unknown) {
    const command = feishuCommand(event, binding);
    if (!command) return;
    if (signal.aborted || !listening) throw new Error('Feishu bridge is disabled');
    try {
      spool.saveInbound(command);
      lastInboundAt = new Date().toISOString();
      spoolProblem = false;
    } catch {
      spoolProblem = true;
      throw new Error('Local message spool is unavailable');
    }
  }

  function close() {
    if (!listening) return;
    listening = false;
    socket.close();
  }

  return {
    setAllowed(allowed: boolean) {
      if (!allowed || signal.aborted || credentialRejected) {
        close();
        return;
      }
      if (listening || starting) return;
      listening = true;
      starting = socket.start(receive).then(() => {
        // A pending connection can finish opening after permission is revoked.
        if (!listening && socket.state() !== 'idle') socket.close();
      }, close).finally(() => { starting = undefined; });
    },
    status(): Omit<ChannelRuntime, 'sessionRef'> {
      const alive = socket.state();
      const state = credentialRejected ? 'auth-required' : spoolProblem ? 'degraded' :
        alive === 'connected' ? 'ready' : alive === 'idle' || alive === 'connecting' ? 'starting' : 'degraded';
      const reason = spoolProblem ? 'spool-unavailable' : state === 'degraded' ? 'platform-disconnected' : undefined;
      return { route, state, reason, lastInboundAt };
    },
    authRejected() { credentialRejected = true; close(); },
    async dispose() { close(); await starting; },
  };
}
