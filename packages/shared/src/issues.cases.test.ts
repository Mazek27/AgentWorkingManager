import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs recorder without types
import { buildCases } from '../scripts/record-issues.mjs';
import * as shared from './index.js';

/**
 * issues.cases.json is recorded from the real zod schemas (`pnpm --filter @awm/shared record:issues`) and asserted by
 * crates/awm-shared/src/issues_cases.rs. This test keeps the file in step with the schemas.
 */
describe('issues.cases.json', () => {
  it('is up to date with the zod schemas', () => {
    const { cases } = buildCases(shared);
    const file = JSON.parse(readFileSync(new URL('./issues.cases.json', import.meta.url), 'utf8'));
    expect(file).toEqual(cases);
  });
});
