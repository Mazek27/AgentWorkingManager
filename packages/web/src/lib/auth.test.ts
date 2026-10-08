import { describe, expect, it } from 'vitest';
import { hashWithoutToken, tokenFromHash } from './auth';

describe('#token= login links', () => {
  it('reads the token from the hash', () => {
    expect(tokenFromHash('#token=abc_DEF-123')).toBe('abc_DEF-123');
    expect(tokenFromHash('token=a%2Bb')).toBe('a+b');
    expect(tokenFromHash('#x=1&token=t0k3n')).toBe('t0k3n');
    expect(tokenFromHash('')).toBeNull();
    expect(tokenFromHash('#token=')).toBeNull();
    expect(tokenFromHash('#section')).toBeNull();
  });

  it('scrubs only the token from the hash', () => {
    expect(hashWithoutToken('#token=abc')).toBe('');
    expect(hashWithoutToken('#x=1&token=abc')).toBe('#x=1');
    expect(hashWithoutToken('')).toBe('');
  });
});
