import { describe, expect, it } from 'vitest';
import {
  bumpCounterValue,
  compareCounterValues,
  formatCounterValue,
  inferCounterShape,
  parseCounterValue,
} from './index.js';

describe('counter helpers', () => {
  it('parses by kind', () => {
    expect(parseCounterValue('int', '0073')).toBe(73);
    expect(parseCounterValue('int', '1.2.3')).toBeNull();
    expect(parseCounterValue('semver', '0.66.0')).toEqual([0, 66, 0]);
    expect(parseCounterValue('semver', '66')).toBeNull();
  });
  it('infers shape', () => {
    expect(inferCounterShape('migration', '0072')).toEqual({ kind: 'int', width: 4 });
    expect(inferCounterShape('other', '1.2.3')).toEqual({ kind: 'semver', width: 0 });
    expect(inferCounterShape('other', '007')).toEqual({ kind: 'int', width: 3 });
    expect(inferCounterShape('other', '7')).toEqual({ kind: 'int', width: 0 });
  });
  it('compares numerically', () => {
    expect(compareCounterValues('int', '0100', '0099')).toBe(1);
    expect(compareCounterValues('semver', '0.9.0', '0.10.0')).toBe(-1);
    expect(compareCounterValues('semver', '1.0.0', '1.0.0')).toBe(0);
  });
  it('formats and bumps', () => {
    expect(formatCounterValue('int', 4, 73)).toBe('0073');
    expect(bumpCounterValue('int', 4, '0072')).toBe('0073');
    expect(bumpCounterValue('semver', 0, '0.65.3')).toBe('0.65.4');
    expect(bumpCounterValue('semver', 0, '0.65.3', 'minor')).toBe('0.66.0');
    expect(bumpCounterValue('semver', 0, '0.65.3', 'major')).toBe('1.0.0');
    expect(() => bumpCounterValue('int', 0, 'x')).toThrow();
  });
});
