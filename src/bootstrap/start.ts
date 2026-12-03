import { readFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { z } from 'zod';
import { readingSectionSchema } from '../contracts/reading.js';
import { offersConfigSchema } from '../contracts/briefing.js';
import { channelNameSchema } from '../contracts/channel.js';
import { memoryRetrieverSchema } from '../contracts/memory.js';
import { evolutionRuleSchema } from '../contracts/evolution.js';
import { plannerConfigSchema } from '../contracts/tasks.js';
import { agentModelSchema, dreamModelSchema, modelCatalogSchema, offerModelSchema, studioModelSchema } from '../adapters/models/openai-chat.js';
import { openReadyWindowsSandbox } from '../adapters/windows/sandbox.js';
import { createReadingApp } from './reading.js';
import { serveReading } from '../adapters/http/reading/server.js';
import { loadLocalTasks } from './local-tasks.js';

const root = process.cwd();
const filename = resolve(root, process.env.DOSELF_DB ?? 'data/doself.sqlite');
const config = process.env.DOSELF_FEEDS_FILE;
const port = z.coerce.number().int().min(0).max(65535).parse(process.env.DOSELF_PORT ?? 4786);
const dshWebPort = z.coerce.number().int().min(1024).max(65535).parse(process.env.DOSELF_DSH_WEB_PORT ?? 4791);
const configSchema = z.array(z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1).max(100),
  section: readingSectionSchema.optional(),
  originalLinks: z.boolean().optional(),
  url: z.url({ protocol: /^https?$/ }).refine(value => {
    const url = new URL(value);
    return !url.username && !url.password;
  }),
})).min(1).max(8).refine(sources => new Set(sources.map(source => source.id)).size === sources.length);
const sources = config ? configSchema.parse(JSON.parse(await readFile(resolve(root, config), 'utf8'))) : undefined;
const offersPath = process.env.DOSELF_OFFERS_FILE;
const offers = offersPath ? offersConfigSchema.parse(JSON.parse(await readFile(resolve(root, offersPath), 'utf8'))) : undefined;
const briefingHour = z.coerce.number().int().min(0).max(23).optional().parse(process.env.DOSELF_BRIEFING_HOUR);
const dreamHour = z.coerce.number().int().min(0).max(23).optional().parse(process.env.DOSELF_DREAM_HOUR);
const memoryRetriever = memoryRetrieverSchema.parse(process.env.DOSELF_MEMORY_RETRIEVER ?? 'scan');
const bridgeKey = z.string().min(32).max(200).optional();
const channelKeys = { feishu: bridgeKey.parse(process.env.DOSELF_FEISHU_BRIDGE_KEY), weixin: bridgeKey.parse(process.env.DOSELF_WEIXIN_BRIDGE_KEY) };
const scheduleChannel = channelNameSchema.optional().parse(process.env.DOSELF_SCHEDULED_CHANNEL);
const studioModelPath = process.env.DOSELF_STUDIO_MODEL_FILE;
const studioModel = studioModelPath ? studioModelSchema.parse(JSON.parse(await readFile(resolve(root, studioModelPath), 'utf8'))) : undefined;
const agentModelPath = process.env.DOSELF_AGENT_MODEL_FILE;
const agentModel = agentModelPath ? agentModelSchema.parse(JSON.parse(await readFile(resolve(root, agentModelPath), 'utf8'))) : undefined;
const catalogPath = process.env.DOSELF_MODEL_PROFILES_FILE;
const modelCatalog = catalogPath ? modelCatalogSchema.parse(JSON.parse(await readFile(resolve(root, catalogPath), 'utf8'))) : undefined;
const offerModelPath = process.env.DOSELF_OFFER_MODEL_FILE;
const offerModel = offerModelPath ? offerModelSchema.parse(JSON.parse(await readFile(resolve(root, offerModelPath), 'utf8'))) : undefined;
const dreamModelPath = process.env.DOSELF_DREAM_MODEL_FILE;
const dreamModel = dreamModelPath ? dreamModelSchema.parse(JSON.parse(await readFile(resolve(root, dreamModelPath), 'utf8'))) : undefined;
const localTasksPath = process.env.DOSELF_TASK_MODULES_FILE;
const plannerPath = process.env.DOSELF_PLANNER_FILE;
const plannerConfig = plannerPath ? plannerConfigSchema.parse(JSON.parse(await readFile(resolve(root, plannerPath), 'utf8'))) : undefined;
const planner = plannerConfig && { ...plannerConfig, key: z.string().regex(/^[a-zA-Z0-9._-]{32,200}$/)
  .parse(process.env[plannerConfig.credentialEnv]) };
const evolutionRulesPath = process.env.DOSELF_EVOLUTION_RULES_FILE;
const sandboxLauncher = process.env.DOSELF_SANDBOX_LAUNCHER;
const sandboxEvidence = process.env.DOSELF_SANDBOX_EVIDENCE_FILE;
if (Boolean(sandboxLauncher) !== Boolean(sandboxEvidence)) throw new Error('Windows sandbox requires its launcher and readiness evidence');

let app: Awaited<ReturnType<typeof createReadingApp>> | undefined;
let server: Awaited<ReturnType<typeof serveReading>> | undefined;
try {
  server = await serveReading(async () => {
    const localTasks = localTasksPath ? await loadLocalTasks(resolve(root, localTasksPath)) : undefined;
    const evolutionRules = evolutionRulesPath ? z.array(evolutionRuleSchema).max(16)
      .refine(rules => new Set(rules.map(rule => rule.taskId)).size === rules.length &&
        rules.every(rule => rule.dataset.cases.length <= 16))
      .parse(JSON.parse(await readFile(resolve(root, evolutionRulesPath), 'utf8'))) : undefined;
    await mkdir(dirname(filename), { recursive: true });
    const sandbox = sandboxLauncher && sandboxEvidence ? await openReadyWindowsSandbox({ launcher: resolve(root, sandboxLauncher),
      stagingDirectory: resolve(dirname(filename), 'sandbox-work'), evidenceFile: resolve(root, sandboxEvidence) }) : undefined;
    app = await createReadingApp({ filename, sources, offers, briefingHour, dreamHour,
      dreamAutoMerge: process.env.DOSELF_DREAM_AUTO_MERGE === '1', scheduleChannel, studioModel, agentModel, offerModel, dreamModel,
      memoryRetriever, sandbox, localTasks, evolutionRules, modelCatalog, dshWebPort });
    return app;
  }, { port, webRoot: resolve(root, 'dist/web'), channelKeys, planner });
  const address = server.address();
  const active = app;
  const listener = server;
  if (!active || !address || typeof address === 'string') throw new Error('Reading did not bind a TCP port');
  active.start();
  console.log(`DoSelf · http://127.0.0.1:${address.port}/`);
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    listener.close(async () => {
      try {
        await active.close();
      } catch (error) {
        console.error(error);
        process.exitCode = 1;
      }
    });
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
} catch (error) {
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  await app?.close();
  throw error;
}
