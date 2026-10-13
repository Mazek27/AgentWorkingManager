import { describe, expect, it } from 'vitest';
import { GitHubError } from './client.js';
import { createRateLimitPause, DEFAULT_RATE_LIMIT_PAUSE_MS } from './rate-limit.js';

const limited = (retryAt?: number) => new GitHubError('GitHub rate limit', 'rate_limit', 502, retryAt);

describe('createRateLimitPause', () => {
  it('starts unpaused', () => {
    const p = createRateLimitPause();
    expect(p.until()).toBe(0);
    expect(p.isPaused(1)).toBe(false);
  });

  it('pauses until the error retryAt (exclusive end)', () => {
    const p = createRateLimitPause();
    expect(p.pause(limited(5000), 1000)).toBe(5000);
    expect(p.until()).toBe(5000);
    expect(p.isPaused(4999)).toBe(true);
    expect(p.isPaused(5000)).toBe(false);
  });

  it('pauses for the default period without a retryAt', () => {
    const p = createRateLimitPause();
    expect(p.pause(limited(), 1000)).toBe(1000 + DEFAULT_RATE_LIMIT_PAUSE_MS);
    expect(DEFAULT_RATE_LIMIT_PAUSE_MS).toBe(15 * 60_000);
  });

  it('only extends, never shortens', () => {
    const p = createRateLimitPause();
    p.pause(limited(9000), 0);
    p.pause(limited(3000), 0);
    expect(p.until()).toBe(9000);
    p.pause(limited(12_000), 0);
    expect(p.until()).toBe(12_000);
  });

  it('clear ends the pause; instances are independent', () => {
    const a = createRateLimitPause();
    const b = createRateLimitPause();
    a.pause(limited(9000), 0);
    expect(b.until()).toBe(0);
    a.clear();
    expect(a.until()).toBe(0);
    expect(a.isPaused(1)).toBe(false);
  });

  it('error() is the 502 rate_limit error with retryAt', () => {
    const p = createRateLimitPause();
    p.pause(limited(Date.parse('2026-10-13T12:00:00Z')), 0);
    expect(p.error()).toMatchObject({
      code: 'rate_limit',
      status: 502,
      retryAt: Date.parse('2026-10-13T12:00:00Z'),
      message: 'GitHub rate limit, paused until 2026-10-13T12:00:00.000Z',
    });
  });
});
