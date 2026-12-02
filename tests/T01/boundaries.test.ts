import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { boundaryViolations } from './import-graph.js';

it('T01-C03 accepts production imports and injected public fixtures', () => {
  expect(boundaryViolations(resolve('tsconfig.json'))).toEqual([]);
  expect(boundaryViolations(resolve('tests/fixtures/imports/valid/tsconfig.json'))).toEqual([]);
});

it('T01-C03 rejects aliases, re-exports and dynamic imports across layers', () => {
  expect(boundaryViolations(resolve('tests/fixtures/imports/invalid/tsconfig.json'))).toEqual([
    'plugins/reading.ts -> non-literal import',
    'plugins/reading.ts -> src/adapters/dsh.ts',
    'src/control/index.ts -> src/adapters/sqlite.ts',
    'web/index.ts -> src/control/index.ts',
  ]);
});
