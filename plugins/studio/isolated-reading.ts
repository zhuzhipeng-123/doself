import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DomainError, parse } from '../../src/contracts/index.js';
import { readingEditionPolicySchema } from '../../src/contracts/reading.js';
import type { ReadingEditionPolicy, ReadingIsolationBinding, ReadingOrderInput } from '../../src/contracts/reading.js';
import type { CandidateSandbox } from '../../src/contracts/sandbox.js';
import type { StudioIsolationEvidence } from '../../src/contracts/studio.js';

const ref = (value: string) => createHash('sha256').update(value).digest('hex');
const fixtures: ReadingOrderInput[] = [
  { count: 8, saved: [7] }, { count: 8, saved: [7, 2] }, { count: 8, saved: [] },
  { count: 0, saved: [] }, { count: 3, saved: [2, 0, 1] },
];

function program(input: ReadingEditionPolicy) {
  const policy = readingEditionPolicySchema.parse(input);
  return `import { readFile, writeFile } from 'node:fs/promises';
const policy = Object.freeze(${JSON.stringify(policy)});

function pick(input) {
  const items = Array.from({ length: input.count }, (_, index) => index);
  const saved = new Set(input.saved);
  if (policy.savedFirst) items.sort((a, b) => Number(saved.has(b)) - Number(saved.has(a)));
  return items.slice(0, policy.limit ?? items.length);
}

export default async (input, { phase }) => {
  if (phase === 'development') {
    await writeFile('reading-policy.json', JSON.stringify(policy), { flag: 'wx' });
    return JSON.parse(await readFile('reading-policy.json', 'utf8'));
  }
  if (phase === 'evaluation') return input.map(pick);
  return pick(input);
};
`;
}

function expected(input: ReadingOrderInput, policy: ReadingEditionPolicy) {
  const positions = Array.from({ length: input.count }, (_, index) => index);
  const saved = new Set(input.saved);
  const ordered = policy.savedFirst ? positions.filter(value => saved.has(value)).concat(positions.filter(value => !saved.has(value))) : positions;
  return ordered.slice(0, policy.limit ?? positions.length);
}

const selectionSchema = z.array(z.number().int().nonnegative()).max(1600);

export function isolatedReading(sandbox: CandidateSandbox) {
  async function prepare(policy: ReadingEditionPolicy): Promise<StudioIsolationEvidence> {
    const source = program(policy);
    const development = await sandbox.run('development', source, null);
    const checked = parse(readingEditionPolicySchema, development.output);
    if (JSON.stringify(checked) !== JSON.stringify(readingEditionPolicySchema.parse(policy))) throw mismatch();
    const evaluation = await sandbox.run('evaluation', source, fixtures);
    const selected = parse(z.array(selectionSchema).length(fixtures.length), evaluation.output);
    if (evaluation.candidateHash !== development.candidateHash ||
        JSON.stringify(selected) !== JSON.stringify(fixtures.map(input => expected(input, policy)))) throw mismatch();
    return { version: 1, candidateHash: development.candidateHash, environmentRef: sandbox.environmentRef, developmentRef: development.evidenceHash,
      evaluationRef: evaluation.evidenceHash, fixtureRef: evaluation.inputHash };
  }

  function compatible(binding: ReadingIsolationBinding, policy: ReadingEditionPolicy) {
    return binding.version === 1 && binding.environmentRef === sandbox.environmentRef && binding.candidateHash === ref(program(policy));
  }

  async function execute(binding: ReadingIsolationBinding, policy: ReadingEditionPolicy, input: ReadingOrderInput) {
    if (!compatible(binding, policy)) throw mismatch();
    const result = await sandbox.run('execution', program(policy), input);
    const selected = parse(selectionSchema, result.output);
    if (result.candidateHash !== binding.candidateHash || JSON.stringify(selected) !== JSON.stringify(expected(input, policy))) throw mismatch();
    return { input, selected, ref: result.evidenceHash };
  }

  return { prepare, compatible, execute };
}

function mismatch() { return new DomainError('CONFLICT', '隔离产物与受信阅读规则的结果不一致'); }
