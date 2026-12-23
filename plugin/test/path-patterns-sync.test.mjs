// plugin/hooks/scripts/lib/path-patterns.mjs is a hand-kept copy of the matching half of
// packages/shared/src/pathPatterns.ts: run both on the same inputs. Needs `pnpm --filter @awm/shared build`.
import { describe, expect, it } from 'vitest';
import * as shared from '../../packages/shared/dist/pathPatterns.js';
import cases from '../../packages/shared/src/helpers.cases.json' with { type: 'json' };
import * as plugin from '../hooks/scripts/lib/path-patterns.mjs';

const { normalize, glob, matches, overlap } = cases.pathPatterns;

// Every string of the shared cases plus edge shapes they lack; each is tried both as a path and as a pattern.
const inputs = [
  ...new Set([
    ...normalize.map(([raw]) => raw),
    ...glob.map(([pattern]) => pattern),
    ...matches.flatMap(([path, pattern]) => [path, pattern]),
    ...overlap.flatMap(([a, b]) => [a, b]),
    'src/a**b.ts',
    'src/**/**/x',
    'a^$|.b/c',
    'a^$|.*/c',
  ]),
];

const binary = ['pathMatchesPattern'];

describe('path-patterns.mjs equals shared pathPatterns.ts', () => {
  it.each(Object.keys(plugin))('%s', (name) => {
    expect(shared[name]).toBeTypeOf('function');
    const args = binary.includes(name) ? inputs.flatMap((a) => inputs.map((b) => [a, b])) : inputs.map((a) => [a]);
    expect(plugin[name].length).toBe(shared[name].length);
    const diverged = args.filter((a) => plugin[name](...a) !== shared[name](...a));
    expect(diverged).toEqual([]);
  });
});
