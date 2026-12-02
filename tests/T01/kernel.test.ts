import { describe, expect, it, vi } from 'vitest';
import { Kernel } from '../../src/kernel/index.js';
import { manifestSchema, type Plugin } from '../../src/contracts/index.js';

function plugin(id: string, requires: string[] = [], activate: Plugin['activate'] = () => {}, version = '1.0.0'): Plugin {
  return {
    manifest: {
      id, version, apiMajor: 1, entry: id, provides: id === 'score' ? ['score@1'] : [], requires,
      grants: [], ownedResources: [],
    },
    activate,
  };
}

describe('plugin lifecycle', () => {
  it('T01-C01 releases listeners, timers and handles in reverse order', async () => {
    vi.useFakeTimers();
    try {
      const kernel = new Kernel();
      const order: string[] = [];
      let count = 0;
      await kernel.enable([plugin('clock', [], scope => {
        scope.on('tick', () => count++);
        scope.interval(() => count++, 10);
        scope.own(() => { order.push('first'); });
        scope.own(() => { order.push('second'); });
      })]);
      expect(kernel.events.at(-1)).toMatchObject({ type: 'plugin.enabled', resources: 4 });
      kernel.emit('tick');
      vi.advanceTimersByTime(10);
      expect(count).toBe(2);
      await kernel.disable('clock');
      await kernel.disable('clock');
      kernel.emit('tick');
      vi.advanceTimersByTime(100);
      expect(count).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
      expect(order).toEqual(['second', 'first']);
      expect(kernel.events.at(-1)).toMatchObject({ type: 'plugin.disposed', resources: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('T01-C02 pins old runs and rolls back an unsuccessful replacement', async () => {
    const kernel = new Kernel();
    const dispose = vi.fn();
    const add = (increment: (input: number) => number, version: string) =>
      plugin('score', [], scope => {
        scope.provide('score@1', value => increment(Number(value)));
        if (version === '1.0.0') scope.own(dispose);
      }, version);
    const assertBusiness = (run: ReturnType<Kernel['bind']>) => {
      expect(run.call('score@1', 6)).toBe(7);
      expect(() => run.call('private@1', 6)).toThrow(expect.objectContaining({ code: 'DENIED' }));
    };
    await kernel.enable([add(input => input + 1, '1.0.0')]);
    const oldRun = kernel.bind(['score@1']);
    await kernel.enable([add(input => 1 + input, '1.0.1')]);
    const nextRun = kernel.bind(['score@1']);
    expect(nextRun.versions).toEqual({ score: '1.0.1' });
    expect(oldRun.versions).toEqual({ score: '1.0.0' });
    assertBusiness(oldRun);
    assertBusiness(nextRun);
    expect(dispose).not.toHaveBeenCalled();
    const clean = vi.fn();
    const bad = plugin('score', [], scope => {
      scope.own(clean);
      throw new Error('fixture failure');
    }, '1.0.2');
    await expect(kernel.enable([bad])).rejects.toThrow('fixture failure');
    expect(clean).toHaveBeenCalledOnce();
    expect(kernel.events.at(-1)).toMatchObject({ type: 'plugin.failed', resources: 0 });
    await expect(kernel.enable([{ ...bad, manifest: { ...bad.manifest, apiMajor: 2 } }]))
      .rejects.toThrow(expect.objectContaining({ code: 'INCOMPATIBLE' }));
    const afterFailure = kernel.bind(['score@1']);
    expect(afterFailure.versions).toEqual({ score: '1.0.1' });
    assertBusiness(afterFailure);
    await oldRun.release();
    expect(dispose).toHaveBeenCalledOnce();
    await nextRun.release();
    await afterFailure.release();
    await kernel.disable('score');
  });

  it('T01-C03 validates manifests and sorts dependencies before activating', async () => {
    const kernel = new Kernel();
    const order: string[] = [];
    const base = plugin('base', [], () => { order.push('base'); });
    const app = plugin('app', ['base'], () => { order.push('app'); });
    expect(manifestSchema.safeParse({ ...app.manifest, version: 'unstable' }).success).toBe(false);
    await expect(kernel.enable([app])).rejects.toThrow(/app -> base/);
    await expect(kernel.enable([app, plugin('base', ['app'])])).rejects.toThrow(/app -> base -> app/);
    expect(order).toEqual([]);
    await kernel.enable([app, base]);
    expect(order).toEqual(['base', 'app']);
    await expect(kernel.disable('base')).rejects.toThrow(/app/);
    await kernel.disable('app');
    await kernel.disable('base');
  });
});
