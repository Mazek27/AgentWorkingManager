import type { TemplateParam } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  initialParamValues,
  missingParams,
  paramPayload,
  paramRowsError,
  paramRowsOf,
  paramSpecs,
  verificationSpecs,
} from './templateParams';

const params: TemplateParam[] = [
  { name: 'version', description: 'Release version', required: true },
  { name: 'branch', default: 'main', required: true },
  { name: 'note', required: false },
];

describe('templateParams', () => {
  it('initialParamValues takes defaults, else empty', () => {
    expect(initialParamValues(params)).toEqual({ version: '', branch: 'main', note: '' });
  });

  it('missingParams: required without default and blank only', () => {
    expect(missingParams(params, initialParamValues(params)).map((p) => p.name)).toEqual(['version']);
    expect(missingParams(params, { version: '  ', branch: '', note: '' }).map((p) => p.name)).toEqual(['version']);
    expect(missingParams(params, { version: '1.2', branch: '', note: '' })).toEqual([]);
  });

  it('paramPayload keeps non-blank values only', () => {
    expect(paramPayload(params, { version: '1.2', branch: 'main', note: ' ' })).toEqual({
      version: '1.2',
      branch: 'main',
    });
    expect(paramPayload(params, { version: '', branch: '', note: '' })).toBeUndefined();
  });

  it('paramRowsOf / paramSpecs round trip, blanks omitted', () => {
    const rows = paramRowsOf({ params });
    expect(rows[0]).toEqual({ name: 'version', description: 'Release version', default: '', required: true });
    expect(paramSpecs([...rows, { name: ' ', description: '', default: '', required: false }])).toEqual([
      { name: 'version', description: 'Release version', required: true },
      { name: 'branch', default: 'main', required: true },
      { name: 'note', required: false },
    ]);
    expect(paramRowsOf(null)).toEqual([]);
  });

  it('paramRowsError flags invalid and duplicate names', () => {
    const row = (name: string) => ({ name, description: '', default: '', required: false });
    expect(paramRowsError([row('ok'), row('')])).toBeNull();
    expect(paramRowsError([row('1bad')])).toContain('not a valid name');
    expect(paramRowsError([row('a'), row('a')])).toContain('unique');
  });

  it('verificationSpecs trims and drops blanks', () => {
    expect(verificationSpecs([' Tests green ', '', '  '])).toEqual(['Tests green']);
  });
});
