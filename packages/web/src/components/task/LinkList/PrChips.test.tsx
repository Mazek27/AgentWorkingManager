import { describe, expect, it } from 'vitest';
import type { PrSource } from '@awm/shared';
import { renderStatic } from '@/test/renderStatic';
import { PrChips } from './PrChips';

const URL_A = 'https://github.com/o/r/pull/12';
const URL_B = 'https://github.com/o/r/pull/13';
const URL_C = 'https://github.com/o/r/pull/14';
const src = (over: Partial<PrSource>): PrSource => ({
  url: URL_A,
  source: 'key-match',
  matchedKey: 'AWM-12',
  matchedIn: 'branch',
  linkedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  ...over,
});

describe('PrChips link source', () => {
  it('explains how a PR was linked: branch, title, marker', () => {
    const html = renderStatic(
      <PrChips
        prs={[URL_A, URL_B, URL_C]}
        idPrefix="t"
        prSources={[src({}), src({ url: URL_B, matchedIn: 'title' }), src({ url: URL_C, source: 'plugin', matchedIn: 'marker' })]}
      />,
    );
    expect(html).toContain('Linked by branch name (AWM-12), 5m ago');
    expect(html).toContain('Linked by PR title (AWM-12)');
    expect(html).toContain('Linked by commit marker (AWM-12)');
    expect(html).toContain(URL_A);
  });

  it('a manual PR (no row, or a manual row) has only its URL as tip', () => {
    const none = renderStatic(<PrChips prs={[URL_A]} idPrefix="t" />);
    expect(none).toContain(`data-tip="${URL_A}"`);
    expect(none).not.toContain('Linked by');
    const manual = renderStatic(<PrChips prs={[URL_A]} idPrefix="t" prSources={[src({ source: 'manual', matchedKey: null, matchedIn: null })]} />);
    expect(manual).not.toContain('Linked by');
  });
});
