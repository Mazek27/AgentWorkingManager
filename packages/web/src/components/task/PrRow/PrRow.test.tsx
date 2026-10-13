import type { PrSource } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { PrRow } from './PrRow';

const URL_A = 'https://github.com/o/r/pull/12';
const NOW = Date.now();
const st = (over: Record<string, unknown> = {}) =>
  ({
    url: URL_A,
    repo: 'o/r',
    number: 12,
    title: 'Twelve',
    state: 'open',
    checks: 'failure',
    mergedAt: null,
    fetchedAt: new Date(NOW - 180_000).toISOString(),
    checkedAt: new Date(NOW - 180_000).toISOString(),
    error: null,
    ...over,
  }) as never;
const src = (over: Partial<PrSource>): PrSource => ({
  url: URL_A,
  source: 'key-match',
  matchedKey: 'AWM-12',
  matchedIn: 'branch',
  linkedAt: new Date(NOW - 5 * 60_000).toISOString(),
  ...over,
});
const row = (props: Parameters<typeof PrRow>[0]) =>
  renderStatic(
    <ul>
      <PrRow {...props} />
    </ul>,
  );

describe('PrRow', () => {
  it('puts the owner/repo#n link, the State chip with the CI dot and the muted caption in a row', () => {
    const html = row({ url: URL_A, status: st({ checks: 'success' }) });
    const link = html.indexOf('>o/r#12</a>');
    const chip = html.indexOf('aria-label="PR #12 open, checks passed"');
    const caption = html.indexOf('Checks passed · updated 3m ago');
    expect(link).toBeGreaterThan(-1);
    expect(chip).toBeGreaterThan(link);
    expect(caption).toBeGreaterThan(chip);
    expect(html).toMatch(/<a href="https:\/\/github.com\/o\/r\/pull\/12" target="_blank" rel="noreferrer"/);
  });

  it('shows failed checks in red', () => {
    expect(row({ url: URL_A, status: st() })).toMatch(/text-red-text[^>]*>Checks failed · updated/);
  });

  it('a merged PR has no checks in the caption', () => {
    const html = row({ url: URL_A, status: st({ state: 'merged' }) });
    expect(html).not.toContain('Checks');
    expect(html).toContain('updated');
  });

  it('shows a never-fetched PR as an unknown Data ring with the error as caption', () => {
    const html = row({ url: URL_A, status: st({ checkedAt: null, error: 'Pull request not found' }) });
    expect(html).toContain('>unknown</span>');
    expect(html).toContain('font-mono');
    expect(html).toMatch(/text-muted[^>]*>Pull request not found</);
  });

  it('without a status shows the short label only', () => {
    const html = row({ url: URL_A });
    expect(html).toContain('>PR #12</a>');
    expect(html).not.toContain('updated');
  });

  it('explains how a PR was linked; a manual PR has only its URL as tip', () => {
    expect(row({ url: URL_A, source: src({}) })).toContain('Linked by branch name (AWM-12), 5m ago');
    const manual = row({ url: URL_A, source: src({ source: 'manual', matchedKey: null, matchedIn: null }) });
    expect(manual).toContain(`data-tip="${URL_A}"`);
    expect(manual).not.toContain('Linked by');
  });

  it('adds an unlink button (disabled while removing) only with onRemove', () => {
    expect(row({ url: URL_A, removing: true, onRemove: () => {} })).toMatch(
      /<button[^>]*aria-label="Unlink https:\/\/github.com\/o\/r\/pull\/12"[^>]*disabled=""/,
    );
    expect(row({ url: URL_A })).not.toContain('Unlink');
  });
});
