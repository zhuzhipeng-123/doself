import { Context } from '@deepseek-ai/cordis';
import { EventEmitter } from 'node:events';
import { API_MAJOR, DomainError, manifestSchema, parse } from '../contracts/index.js';
import type { CapabilityHandler, Disposer, Manifest, Plugin } from '../contracts/index.js';

interface Instance {
  manifest: Manifest;
  dependencies: Instance[];
  services: Map<string, CapabilityHandler>;
  disposers: Disposer[];
  pins: number;
  active: boolean;
  disposed: boolean;
}

type PluginEvent = {
  type: 'plugin.enabled' | 'plugin.failed' | 'plugin.disposed' | 'binding.changed';
  id: string;
  version: string;
  resources: number;
};

function ordered(manifests: Map<string, Manifest>): string[] {
  const result: string[] = [];
  const done = new Set<string>();
  function visit(id: string, path: string[]) {
    if (done.has(id)) return;
    const chain = [...path, id];
    if (path.includes(id)) throw new DomainError('INVALID_INPUT', `Dependency cycle: ${chain.join(' -> ')}`);
    const manifest = manifests.get(id);
    if (!manifest) throw new DomainError('MISSING_DEP', chain.join(' -> '));
    manifest.requires.forEach(dependency => visit(dependency, chain));
    done.add(id);
    result.push(id);
  }
  manifests.forEach((_, id) => visit(id, []));
  return result;
}

export class Kernel {
  private readonly context = new Context();
  private readonly bus = new EventEmitter();
  private readonly active = new Map<string, Instance>();
  private readonly journal: PluginEvent[] = [];
  private mutating = false;

  get events(): readonly PluginEvent[] {
    return this.journal.slice();
  }

  emit(event: string) {
    this.bus.emit(event);
  }

  async enable(plugins: readonly Plugin[]) {
    if (this.mutating) throw new DomainError('CONFLICT', 'Plugin change in progress');
    this.mutating = true;
    const created: Instance[] = [];
    try {
      const candidates = new Map<string, Plugin>();
      const manifests = new Map([...this.active].map(([id, entry]) => [id, entry.manifest]));
      for (const plugin of plugins) {
        const manifest = parse(manifestSchema, plugin.manifest);
        if (manifest.apiMajor !== API_MAJOR) throw new DomainError('INCOMPATIBLE', manifest.id);
        if (candidates.has(manifest.id)) throw new DomainError('CONFLICT', manifest.id);
        candidates.set(manifest.id, { manifest, activate: plugin.activate });
        manifests.set(manifest.id, manifest);
      }
      const capabilities = new Set<string>();
      for (const manifest of manifests.values()) {
        for (const ref of manifest.provides) {
          if (capabilities.has(ref)) throw new DomainError('CONFLICT', `Duplicate capability: ${ref}`);
          capabilities.add(ref);
        }
      }

      const staged = new Map(this.active);
      for (const id of ordered(manifests)) {
        const plugin = candidates.get(id);
        if (!plugin) continue;
        const dependencies = plugin.manifest.requires.map(dependency => staged.get(dependency)!);
        const entry: Instance = {
          manifest: plugin.manifest, dependencies, services: new Map(), disposers: [],
          pins: 0, active: false, disposed: false,
        };
        created.push(entry);
        dependencies.forEach(dependency => dependency.pins++);
        await this.activate(plugin, entry);
        staged.set(id, entry);
      }

      const retired: Instance[] = [];
      for (const entry of created) {
        const id = entry.manifest.id;
        const old = this.active.get(id);
        if (old) {
          old.active = false;
          retired.push(old);
        }
        entry.active = true;
        this.active.set(id, entry);
        this.record('binding.changed', entry);
        this.record('plugin.enabled', entry);
      }
      await Promise.all(retired.map(entry => this.disposeIfIdle(entry)));
    } catch (error) {
      for (const entry of created.reverse()) {
        await this.disposeIfIdle(entry);
        this.record('plugin.failed', entry);
      }
      throw error;
    } finally {
      this.mutating = false;
    }
  }

  private async activate(plugin: Plugin, entry: Instance) {
    const own = (dispose: Disposer) => {
      if (entry.disposed) throw new DomainError('CONFLICT', 'Plugin scope is closed');
      entry.disposers.push(this.context.effect(() => dispose));
    };
    const guarded = (listener: () => void) => () => {
      if (entry.active) listener();
    };
    let registering = true;
    try {
      await plugin.activate({
        own,
        on: (event, listener) => {
          if (entry.disposed) throw new DomainError('CONFLICT', 'Plugin scope is closed');
          const handler = guarded(listener);
          this.bus.on(event, handler);
          own(() => { this.bus.off(event, handler); });
        },
        interval: (listener, delay) => {
          if (entry.disposed) throw new DomainError('CONFLICT', 'Plugin scope is closed');
          const timer = setInterval(guarded(listener), delay);
          own(() => clearInterval(timer));
        },
        provide: (ref, handler) => {
          if (!registering || !entry.manifest.provides.includes(ref)) {
            throw new DomainError('DENIED', `Undeclared or closed capability registration: ${ref}`);
          }
          if (entry.services.has(ref)) throw new DomainError('CONFLICT', ref);
          entry.services.set(ref, handler);
        },
        call: (ref, input) => {
          if (entry.disposed || !entry.manifest.grants.includes(ref)) throw new DomainError('DENIED', ref);
          const handler = entry.dependencies.find(dependency => dependency.services.has(ref))?.services.get(ref);
          if (!handler) throw new DomainError('MISSING_DEP', ref);
          return handler(input);
        },
      });
      for (const ref of entry.manifest.provides) {
        if (!entry.services.has(ref)) throw new DomainError('MISSING_DEP', `Missing implementation: ${ref}`);
      }
    } finally {
      registering = false;
    }
  }

  bind(refs: readonly string[]) {
    const services = new Map<string, CapabilityHandler>();
    const entries = new Set<Instance>();
    for (const ref of refs) {
      const entry = [...this.active.values()].find(value => value.services.has(ref));
      const handler = entry?.services.get(ref);
      if (!entry || !handler) throw new DomainError('MISSING_DEP', ref);
      entries.add(entry);
      services.set(ref, handler);
    }
    entries.forEach(entry => entry.pins++);
    let released = false;
    return {
      versions: Object.freeze(Object.fromEntries([...entries].map(entry => [entry.manifest.id, entry.manifest.version]))),
      call(ref: string, input: unknown) {
        const handler = services.get(ref);
        if (released || !handler) throw new DomainError('DENIED', ref);
        return handler(input);
      },
      release: async () => {
        if (released) return;
        released = true;
        await Promise.all([...entries].map(entry => {
          entry.pins--;
          return this.disposeIfIdle(entry);
        }));
      },
    };
  }

  async disable(id: string) {
    if (this.mutating) throw new DomainError('CONFLICT', 'Plugin change in progress');
    const entry = this.active.get(id);
    if (!entry) return;
    const dependent = [...this.active.values()].find(value => value.manifest.requires.includes(id));
    if (dependent) throw new DomainError('CONFLICT', `${dependent.manifest.id} requires ${id}`);
    this.mutating = true;
    try {
      this.active.delete(id);
      entry.active = false;
      this.record('binding.changed', entry);
      await this.disposeIfIdle(entry);
    } finally {
      this.mutating = false;
    }
  }

  async close() {
    const manifests = new Map([...this.active].map(([id, entry]) => [id, entry.manifest]));
    for (const id of ordered(manifests).reverse()) await this.disable(id);
  }

  private async disposeIfIdle(entry: Instance) {
    if (entry.active || entry.pins || entry.disposed) return;
    entry.disposed = true;
    const disposers = entry.disposers.splice(0).reverse();
    let failures = 0;
    for (const dispose of disposers) {
      try {
        await dispose();
      } catch {
        failures++;
      }
    }
    entry.services.clear();
    for (const dependency of entry.dependencies) {
      dependency.pins--;
      await this.disposeIfIdle(dependency);
    }
    this.record(failures ? 'plugin.failed' : 'plugin.disposed', entry, failures);
  }

  private record(type: PluginEvent['type'], entry: Instance, resources = entry.disposers.length) {
    this.journal.push({ type, id: entry.manifest.id, version: entry.manifest.version, resources });
  }
}
