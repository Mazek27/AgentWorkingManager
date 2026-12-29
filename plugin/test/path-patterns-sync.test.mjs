// crates/awm-client/src/paths.rs is a hand-kept port of the matching half of packages/shared/src/pathPatterns.ts:
// run both on the same inputs. Needs `pnpm --filter @awm/shared build`.
import { describe, expect, it } from 'vitest';
import * as shared from '../../packages/shared/dist/pathPatterns.js';
import cases from '../../packages/shared/src/helpers.cases.json' with { type: 'json' };
import { probe } from './helpers/probe.mjs';
import './helpers/client-env.mjs';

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

describe('paths.rs equals shared pathPatterns.ts', () => {
  it.each(['normalizePathPattern', 'isGlobPattern', 'pathMatchesPattern'])('%s', (name) => {
    expect(shared[name]).toBeTypeOf('function');
    const args =
      name === 'pathMatchesPattern' ? inputs.flatMap((a) => inputs.map((b) => [a, b])) : inputs.map((a) => [a]);
    const rust = probe('batch', name, args);
    expect(rust).toHaveLength(args.length);
    expect(args.filter((a, i) => rust[i] !== shared[name](...a))).toEqual([]);
  });
});
