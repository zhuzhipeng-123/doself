import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { DomainError, parse } from '../../src/contracts/index.js';
import { automationItemsSchema, automationPlanSchema, filterItemsCapability, limitItemsCapability,
  projectItemsCapability } from '../../src/contracts/automation.js';
import type { AutomationBinding, AutomationItems, AutomationPlan, AutomationStep } from '../../src/contracts/automation.js';
import type { CandidateSandbox } from '../../src/contracts/sandbox.js';

export const automationDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const programDigest = (value: string) => createHash('sha256').update(value).digest('hex');

function program(steps: AutomationStep[]) {
  return `import { readFile, writeFile } from 'node:fs/promises';
const steps = ${JSON.stringify(steps)};
const execute = input => steps.reduce((items, step) => {
  if (step.capability === ${JSON.stringify(filterItemsCapability)}) {
    return items.filter(item => Object.hasOwn(item, step.field) && item[step.field] === step.equals);
  }
  if (step.capability === ${JSON.stringify(projectItemsCapability)}) {
    return items.map(item => Object.fromEntries(step.fields.filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]])));
  }
  if (step.capability === ${JSON.stringify(limitItemsCapability)}) return items.slice(0, step.count);
  throw new Error('Unknown capability');
}, input);
export default async (input, { phase }) => {
  if (phase === 'development') {
    await writeFile('automation.json', JSON.stringify(steps), { flag: 'wx' });
    return JSON.parse(await readFile('automation.json', 'utf8'));
  }
  return phase === 'evaluation' ? input.map(execute) : execute(input);
};
`;
}

function oracle(items: AutomationItems, steps: AutomationStep[]) {
  let rows = items;
  for (const step of steps) {
    switch (step.capability) {
      case filterItemsCapability:
        rows = rows.filter(row => Object.entries(row).some(([field, value]) => field === step.field && value === step.equals));
        break;
      case projectItemsCapability: {
        const fields = new Set(step.fields);
        rows = rows.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => fields.has(key))));
        break;
      }
      case limitItemsCapability:
        rows = rows.filter((_, index) => index < step.count);
        break;
    }
  }
  return rows;
}

const fixtures: ReadonlyArray<{ name: string; items: AutomationItems }> = [
  { name: '空列表', items: [] },
  { name: '字段缺失与不同值', items: [{ title: 'A', active: true, score: 1 }, { title: 'B', active: false },
    { title: 'C', score: 1 }, { title: 'D', active: null }, { title: 'E', active: 'true' }] },
];

export function isolatedAutomation(sandbox: CandidateSandbox) {
  async function prepare(proposed: AutomationPlan, baseline: AutomationPlan | null) {
    const plan = parse(automationPlanSchema, JSON.parse(JSON.stringify(proposed)));
    const source = program(plan.steps);
    const candidateHash = programDigest(source);
    const development = await sandbox.run('development', source, null);
    if (development.phase !== 'development' || development.inputHash !== automationDigest({ phase: 'development', input: null }) ||
        development.candidateHash !== candidateHash || !isDeepStrictEqual(development.output, plan.steps)) {
      throw new DomainError('CONFLICT', '隔离候选文件与提交的步骤不一致');
    }
    const samples = [...fixtures, { name: '本任务记录', items: plan.items }];
    const inputs = samples.map(sample => sample.items);
    const evaluation = await sandbox.run('evaluation', source, inputs);
    if (evaluation.phase !== 'evaluation' || evaluation.candidateHash !== candidateHash ||
        evaluation.inputHash !== automationDigest({ phase: 'evaluation', input: inputs })) {
      throw new DomainError('CONFLICT', '隔离评测提交的脚本或样本不一致');
    }
    const results = z.array(automationItemsSchema).length(samples.length).safeParse(evaluation.output);
    const cases = samples.map(({ name, items }, index) => {
      const expected = oracle(items, plan.steps);
      const actual = results.data?.[index];
      return { name, baseline: (baseline ? oracle(index === samples.length - 1 ? baseline.items : items, baseline.steps) : items)
        .map(() => 'item'), proposed: (actual ?? []).map(() => 'item'), passed: isDeepStrictEqual(actual, expected) };
    });
    const binding: AutomationBinding = { plan, candidateHash, environmentRef: sandbox.environmentRef };
    return { binding, isolation: { developmentRef: development.evidenceHash, evaluationRef: evaluation.evidenceHash,
      fixtureRef: evaluation.inputHash }, cases };
  }

  function compatible(binding: AutomationBinding) {
    return binding.environmentRef === sandbox.environmentRef && binding.candidateHash === programDigest(program(binding.plan.steps));
  }

  async function execute(binding: AutomationBinding) {
    if (!compatible(binding)) throw new DomainError('INCOMPATIBLE', '本机隔离环境或自动化脚本已变化');
    const result = await sandbox.run('execution', program(binding.plan.steps), binding.plan.items);
    const items = parse(automationItemsSchema, result.output);
    if (result.phase !== 'execution' || result.candidateHash !== binding.candidateHash ||
        result.inputHash !== automationDigest({ phase: 'execution', input: binding.plan.items }) ||
        !isDeepStrictEqual(items, oracle(binding.plan.items, binding.plan.steps))) {
      throw new DomainError('CONFLICT', '隔离运行结果与受信规则不一致');
    }
    return { items, ref: result.evidenceHash };
  }
  return { prepare, compatible, execute };
}
