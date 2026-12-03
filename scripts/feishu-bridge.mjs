import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { localChannelBridge } from '../dist/src/adapters/channels/bridge-client.js';
import { openChannelSpool } from '../dist/src/adapters/channels/spool.js';
import { feishuListener } from '../dist/src/adapters/channels/feishu/listener.js';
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
const bridge = localChannelBridge('feishu', `http://127.0.0.1:${process.env.DOSELF_PORT ?? 4786}`, required('DOSELF_FEISHU_BRIDGE_KEY'));
const spool = openChannelSpool(resolve(process.env.DOSELF_FEISHU_SPOOL ?? 'data/feishu-bridge.sqlite'));
const remote = new sdk.Client(configuration);
const socket = new sdk.WSClient({ ...configuration, autoReconnect: true, handshakeTimeoutMs: 9000 });
const stop = new AbortController();
const listener = feishuListener(binding, {
  start(receive) {
    const eventDispatcher = new sdk.EventDispatcher({ loggerLevel: sdk.LoggerLevel.fatal, logger: silent }).register({
      'im.message.receive_v1': receive,
    });
    return socket.start({ eventDispatcher });
  },
  close: () => socket.close({ force: true }),
  state: () => socket.getConnectionStatus().state,
}, spool, stop.signal);
const { route } = listener.status();
const signal = () => { stop.abort(); listener.setAllowed(false); };

async function send(id, payload) {
  if (listener.status().state === 'auth-required') return { state: 'failed', reason: 'auth' };
  const result = await sendFeishuDelivery({ id, payload, route, chatId: binding.chatId,
    create: request => remote.im.v1.message.create(request) });
  if (result.reason === 'auth') listener.authRejected();
  return result;
}

try {
  if (!spool.own(bridge.sessionRef, Date.now())) throw new Error('Feishu bridge already owns this spool');
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, signal);
  const worker = [
    bridge.supervise(() => ({ ...listener.status(), runtimeVersion: pinned }), spool, stop.signal, listener.setAllowed),
    bridge.forwardPending(spool, stop.signal), bridge.sendPending(route.account, send, stop.signal, spool),
  ];
  try { await Promise.all(worker); }
  finally { signal(); await Promise.allSettled(worker); }
} catch {
  console.error('Feishu bridge stopped. Check the SDK, local bridge authorization and account configuration.');
  process.exitCode = 1;
} finally {
  signal();
  await listener.dispose();
  spool.release(bridge.sessionRef);
  spool.close();
}
