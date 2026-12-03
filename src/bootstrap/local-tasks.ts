import { readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { DomainError, manifestSchema, parse } from '../contracts/index.js';
import type { Lease, Run, TaskSpec } from '../contracts/control.js';
import { boundedTaskJson, localTaskBinding, localTaskBindingKey, localTaskSchema } from '../contracts/tasks.js';
import type { LocalTaskModule } from '../contracts/tasks.js';
import type { Plugin } from '../contracts/index.js';
import type { Control } from '../control/index.js';
import type { Kernel } from '../kernel/index.js';

const configSchema = z.strictObject({ modules: z.array(z.string().min(1).max(240)).max(32) });
const stepTimeoutMs = 20_000;
export const localTaskTimeoutMs = 120_000;
type ModuleVersion = { pluginId: string; version: string };

export async function loadLocalTasks(filename: string): Promise<LocalTaskModule[]> {
  const manifestFile = await realpath(filename);
  const directory = dirname(manifestFile);
  const config = parse(configSchema, JSON.parse(await readFile(manifestFile, 'utf8')));
  const modules = [];
  for (const entry of config.modules) {
    if (isAbsolute(entry) || !entry.endsWith('.mjs')) {
      throw new DomainError('INVALID_INPUT', '本机任务模块须使用相对配置文件的 .mjs 路径');
    }
    const filename = await realpath(resolve(directory, entry));
    const path = relative(directory, filename);
    if (isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`) || !path.endsWith('.mjs')) {
      throw new DomainError('DENIED', '本机任务模块必须位于配置目录内');
    }
    const moduleUrl = pathToFileURL(filename).href;
    const { default: module } = await import(moduleUrl);
    if (typeof module?.plugin?.activate !== 'function') {
      throw new DomainError('INVALID_INPUT', '本机任务模块缺少 Plugin.activate');
    }
    modules.push(module);
  }
  return modules;
}

export function prepareLocalTasks(modules: readonly LocalTaskModule[], reserved: (id: string) => boolean) {
  const loaded = new Map<string, ModuleVersion>();
  const entries: { id: string; spec: TaskSpec }[] = [];
  const plugins: Plugin[] = [];
  for (const { plugin, tasks } of modules) {
    const manifest = parse(manifestSchema, plugin.manifest);
    plugins.push({ manifest, activate: scope => plugin.activate(scope) });
    for (const { id, spec, input, daily } of parse(z.array(localTaskSchema).max(32), tasks)) {
      if (reserved(id) || loaded.has(id)) throw new DomainError('CONFLICT', `任务标识已占用: ${id}`);
      if (spec.steps.some(step => !manifest.provides.includes(step.capability))) {
        throw new DomainError('DENIED', `任务必须绑定本模块提供的能力: ${id}`);
      }
      if (daily) {
        try { new Intl.DateTimeFormat('en', { timeZone: spec.timezone }); }
        catch { throw new DomainError('INVALID_INPUT', `定时任务时区无效: ${id}`); }
      }
      const owner = { pluginId: manifest.id, version: manifest.version };
      loaded.set(id, owner);
      entries.push({ id, spec: { ...spec, settings: {
        ...spec.settings, [localTaskBindingKey]: { ...owner, input: boundedTaskJson(input ?? null), ...(daily && { daily }) },
      } } });
    }
  }
  return { entries, loaded, plugins };
}

export function requireLocalBinding(spec: TaskSpec, owner: ModuleVersion | undefined) {
  const frozen = localTaskBinding(spec);
  if (!frozen || !owner || owner.pluginId !== frozen.pluginId || owner.version !== frozen.version) {
    throw new DomainError('MISSING_DEP', '运行绑定的任务模块版本未装载');
  }
  return frozen;
}

export async function runLocalTask(control: Control, kernel: Kernel, run: Run, initialLease: Lease,
                                   owner: ModuleVersion | undefined) {
  let lease = initialLease;
  let binding: ReturnType<Kernel['bind']> | undefined;
  let pending: Promise<unknown> | undefined;
  let stepId: string | undefined;
  const executeBy = performance.now() + localTaskTimeoutMs;
  function stopRequested() {
    const heartbeat = control.heartbeat(lease);
    lease = heartbeat.lease;
    if (heartbeat.cancelRequested) control.report(lease, { kind: 'cancelled' });
    else if (heartbeat.pauseRequested) control.report(lease, { kind: 'checkpoint', checkpoint: 'local-task:restart' });
    return heartbeat.cancelRequested || heartbeat.pauseRequested;
  }
  try {
    const frozen = requireLocalBinding(run.bindings, owner);
    const steps = run.bindings.steps;
    binding = kernel.bind(steps.map(step => step.capability));
    if (Object.keys(binding.versions).length !== 1 || binding.versions[frozen.pluginId] !== frozen.version) {
      throw new DomainError('MISSING_DEP', '运行绑定的能力实现未装载');
    }
    const calls = binding;
    let input = frozen.input;
    for (const step of steps) {
      if (stopRequested()) return;
      stepId = step.id;
      const timeLeft = Math.min(stepTimeoutMs, executeBy - performance.now());
      if (timeLeft <= 0) throw new DomainError('TIMEOUT', '本机任务运行超时');
      const stepDeadline = performance.now() + timeLeft;
      const data = { stepId, capabilityId: step.capability, versions: calls.versions };
      lease = control.report(lease, { kind: 'event', type: 'tool.started', data }).lease;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        pending = Promise.resolve(calls.call(step.capability, input));
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new DomainError('TIMEOUT', '本机任务步骤超时')), timeLeft);
        });
        const result = await Promise.race([pending, deadline]);
        pending = undefined;
        if (stopRequested()) return;
        if (performance.now() >= stepDeadline) throw new DomainError('TIMEOUT', '本机任务步骤超时');
        input = boundedTaskJson(result);
      } finally {
        clearTimeout(timer);
      }
      lease = control.report(lease, { kind: 'event', type: 'tool.exited', data }).lease;
    }
    control.report(lease, { kind: 'succeeded', data: { result: input, modelCalls: 0 } });
  } catch (error) {
    if (error instanceof DomainError && error.code === 'STALE_LEASE') return;
    try {
      if (!stopRequested()) control.report(lease, { kind: 'failed',
        code: error instanceof DomainError ? error.code : 'TRANSIENT', retryable: false,
        data: { modelCalls: 0, ...(stepId && { stepId }) } });
    } catch (reportError) {
      if (!(reportError instanceof DomainError && reportError.code === 'STALE_LEASE')) throw reportError;
    }
  } finally {
    if (pending && binding) void pending.then(binding.release, binding.release);
    else await binding?.release();
  }
}
