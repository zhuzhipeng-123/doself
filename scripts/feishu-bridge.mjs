import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { localChannelBridge } from '../dist/src/adapters/channels/bridge-client.js';
import { openChannelSpool } from '../dist/src/adapters/channels/spool.js';
import { feishuCommand, feishuRoute } from '../dist/src/adapters/channels/feishu/inbound.js';
import { sendFeishuDelivery } from '../dist/src/adapters/channels/feishu/send.js';

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

const pinned = '1.77.0';
const require = createRequire(import.meta.url);
const sdkEntry = require.resolve(process.env.DOSELF_FEISHU_SDK_PATH ?? '@larksuiteoapi/node-sdk');
const manifest = JSON.parse(readFileSync(join(dirname(sdkEntry), '..', 'package.json'), 'utf8'));
if (manifest.name !== '@larksuiteoapi/node-sdk' || manifest.version !== pinned) throw new Error(`DoSelf needs Feishu SDK ${pinned}`);
const sdk = require(sdkEntry);
sdk.defaultHttpInstance.defaults.timeout = 10_000;
sdk.defaultHttpInstance.defaults.maxRedirects = 0;
const silent = Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error', 'fatal'].map(level => [level, () => {}]));

const binding = { appId: required('DOSELF_FEISHU_APP_ID'), tenantKey: required('DOSELF_FEISHU_TENANT'),
  openId: required('DOSELF_FEISHU_OPEN_ID'), chatId: required('DOSELF_FEISHU_CHAT_ID'), principal: 'local' };
const configuration = { appId: binding.appId, appSecret: required('DOSELF_FEISHU_APP_SECRET'),
  loggerLevel: sdk.LoggerLevel.fatal, logger: silent };
const route = feishuRoute(binding);
const bridge = localChannelBridge('feishu', `http://127.0.0.1:${process.env.DOSELF_PORT ?? 4786}`, required('DOSELF_FEISHU_BRIDGE_KEY'));
const spool = openChannelSpool(resolve(process.env.DOSELF_FEISHU_SPOOL ?? 'data/feishu-bridge.sqlite'));
const remote = new sdk.Client(configuration);
const socket = new sdk.WSClient({ ...configuration, autoReconnect: true, handshakeTimeoutMs: 9000 });
const stop = new AbortController();
let connected = false;
let credentialRejected = false;
let lastInboundAt;
let spoolProblem = false;
let running;
const signal = () => { stop.abort(); socket.close({ force: true }); };
const dispatcher = new sdk.EventDispatcher({ loggerLevel: sdk.LoggerLevel.fatal, logger: silent }).register({
  'im.message.receive_v1': data => {
    const command = feishuCommand(data, binding);
    if (!command) return;
    if (stop.signal.aborted || !connected) throw new Error('Feishu bridge is disabled');
    try {
      spool.saveInbound(command);
      lastInboundAt = new Date().toISOString();
      spoolProblem = false;
    } catch {
      spoolProblem = true;
      throw new Error('Local message spool is unavailable');
    }
  },
});

function startListening() {
  if (stop.signal.aborted || connected || credentialRejected) return;
  connected = true;
  running = socket.start({ eventDispatcher: dispatcher }).catch(() => { connected = false; });
}
function status() {
  const alive = socket.getConnectionStatus().state;
  const state = credentialRejected ? 'auth-required' : spoolProblem ? 'degraded' :
    alive === 'connected' ? 'ready' : alive === 'idle' || alive === 'connecting' ? 'starting' : 'degraded';
  const reason = spoolProblem ? 'spool-unavailable' : state === 'degraded' ? 'platform-disconnected' : undefined;
  return { route, state, reason, runtimeVersion: pinned, lastInboundAt };
}
async function send(id, payload) {
  if (credentialRejected) return { state: 'failed', reason: 'auth' };
  const result = await sendFeishuDelivery({ id, payload, route, chatId: binding.chatId,
    create: request => remote.im.v1.message.create(request) });
  if (result.reason === 'auth') {
    credentialRejected = true;
    connected = false;
    socket.close({ force: true });
  }
  return result;
}

try {
  if (!spool.own(bridge.sessionRef, Date.now())) throw new Error('Feishu bridge already owns this spool');
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, signal);
  startListening();
  const worker = [bridge.supervise(status, spool, stop.signal, allowed => {
    if (allowed) startListening();
    else if (connected) {
      connected = false;
      socket.close({ force: true });
    }
  }), bridge.forwardPending(spool, stop.signal), bridge.sendPending(route.account, send, stop.signal, spool)];
  try { await Promise.all(worker); }
  finally { signal(); await Promise.allSettled(worker); }
} catch {
  console.error('Feishu bridge stopped. Check the SDK, local bridge authorization and account configuration.');
  process.exitCode = 1;
} finally {
  signal();
  await running;
  spool.release(bridge.sessionRef);
  spool.close();
}
