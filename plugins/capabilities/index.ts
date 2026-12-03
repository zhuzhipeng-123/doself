import { jsonSchema } from '../../src/contracts/index.js';
import type { CapabilityEntry } from '../../src/contracts/capabilities.js';
import { feedCapability, feedImplementationVersion, feedRequestSchema, feedResultSchema, readingTaskId } from '../../src/contracts/reading.js';
import { automationItemsSchema, automationStepSchema, filterItemsCapability, limitItemsCapability,
  projectItemsCapability } from '../../src/contracts/automation.js';
import { agentCapability, agentReplySchema, agentSettingsSchema } from '../../src/contracts/agent-task.js';

export const feedCheckTaskId = 'check-fetch-feed';
export const automationDirectory: readonly CapabilityEntry[] = ([
  [filterItemsCapability, '按值过滤记录', '保留指定字段等于给定值的记录。', 0],
  [projectItemsCapability, '选取字段', '为每条记录保留明确列出的字段。', 1],
  [limitItemsCapability, '限制记录条数', '按当前顺序取前若干条记录。', 2],
] as const).map(([id, name, description, index]) => ({
  id, name, description, kind: 'step', version: '1.0.0',
  usage: '工坊自动化步骤',
  dependencies: [], permissions: ['读取该步骤的本机记录'], referencedBy: [],
  schema: { input: jsonSchema(automationStepSchema.options[index]), output: jsonSchema(automationItemsSchema) },
  canCheck: false,
}));
export const capabilityDirectory: readonly CapabilityEntry[] = [
  {
    id: agentCapability,
    name: '执行单回合 Agent',
    kind: 'step',
    version: '1.0.0',
    description: '执行一条已获准的任务指令，返回文本和可回查的模型回执。',
    usage: '任务页 · Agent 任务',
    dependencies: [],
    permissions: ['向已授权模型发送当前任务的指令'],
    referencedBy: [],
    schema: { input: jsonSchema(agentSettingsSchema), output: jsonSchema(agentReplySchema) },
    canCheck: false,
  },
  {
    id: feedCapability,
    name: '阅读来源采集',
    kind: 'cli',
    version: feedImplementationVersion,
    description: '读取已配置的公开订阅，返回条目、HTTP 状态、内容哈希和退出码。',
    usage: 'python plugins/reading/feed_cli.py --url=<feed-url> [--original-links]',
    dependencies: ['Python 3.11'],
    permissions: ['读取指定 HTTP(S) 信源'],
    referencedBy: [readingTaskId],
    schema: { input: jsonSchema(feedRequestSchema), output: jsonSchema(feedResultSchema) },
    canCheck: true,
  },
  {
    id: 'reading-collection@1',
    name: '阅读收藏操作',
    kind: 'skill',
    version: '1.0.0',
    description: '运行阅读任务、检查信源、管理收藏、搜索本机公众号并从原文导入。',
    usage: 'plugins/reading/SKILL.md',
    dependencies: [feedCapability],
    permissions: ['通过本机阅读入口操作阅读状态'],
    referencedBy: [],
    canCheck: false,
  },
  ...automationDirectory,
];
