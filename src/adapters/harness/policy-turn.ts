import { DomainError } from '../../contracts/index.js';
import type { InferenceReceipt } from '../../contracts/execution.js';
import type { StudioNativeTurn } from '../../contracts/studio.js';
import { runCodexPolicy } from './codex-policy.js';
import { runDshPolicy } from './dsh-policy.js';

export async function runPolicyTurn(options: { harness: StudioNativeTurn['adapter']; directory: string; prompt: string;
  sessionId?: string; codexExecutable?: string }, infer: () => Promise<InferenceReceipt>): Promise<StudioNativeTurn> {
  const { harness, directory, prompt, sessionId, codexExecutable } = options;
  if (harness === 'dsh') {
    const info = await runDshPolicy({ directory, prompt, sessionId }, infer);
    return { adapter: harness, sessionId: info.sessionId, evidenceRef: info.evidence, resumed: info.resumed,
      exitCode: info.exitCode, version: String(info.version), nativeSeq: info.seq, previousTurnSeq: info.previousTurnSeq };
  }
  if (!codexExecutable) throw new DomainError('MISSING_DEP', '没有配置 Codex 执行程序');
  const info = await runCodexPolicy({ executable: codexExecutable, directory, prompt, sessionId }, infer);
  return { adapter: harness, sessionId: info.sessionId, evidenceRef: info.evidence, resumed: Boolean(sessionId),
    exitCode: info.exitCode, eventCount: info.events.length };
}
