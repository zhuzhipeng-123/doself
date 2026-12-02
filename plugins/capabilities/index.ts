import { jsonSchema } from '../../src/contracts/index.js';
import type { CapabilityEntry } from '../../src/contracts/capabilities.js';
import { feedCapability, feedImplementationVersion, feedRequestSchema, feedResultSchema, readingTaskId } from '../../src/contracts/reading.js';

export const feedCheckTaskId = 'check-fetch-feed';
export const capabilityDirectory: readonly CapabilityEntry[] = [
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
    description: '运行阅读任务、识别失败信源并按产物和条目操作阅读状态。',
    usage: 'plugins/reading/SKILL.md',
    dependencies: [feedCapability],
    permissions: ['通过本机阅读入口操作阅读状态'],
    referencedBy: [],
    canCheck: false,
  },
];
