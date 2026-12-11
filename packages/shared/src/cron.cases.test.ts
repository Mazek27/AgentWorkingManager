import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { nextCronRuns } from './cron.js';

/** The case table is shared with the Rust port (crates/awm-shared/src/helpers/cron.rs runs the same file). */
type Cases = { runs: [string, string, number, string, string[]][]; errors: [string, string][] };
const cases = JSON.parse(readFileSync(new URL('./cron.cases.json', import.meta.url), 'utf8')) as Cases;

describe('nextCronRuns shared cases', () => {
  it.each(cases.runs)('%s from %s x%i in %s', (expr, from, n, zone, want) => {
    expect(nextCronRuns(expr, new Date(from), n, zone).map((d) => d.toISOString())).toEqual(want);
  });

  it.each(cases.errors)('%j is rejected', (expr, message) => {
    expect(() => nextCronRuns(expr, new Date(0), 1)).toThrow(message);
  });
});
