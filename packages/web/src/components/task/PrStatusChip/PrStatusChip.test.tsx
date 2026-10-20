import type { PrStatus } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { PrRollupChip } from '@/components/tasks/PrRollupChip';
import { prStatusTip } from '@/lib/links/prStatus';
import { renderStatic } from '@/test/renderStatic';
import { PrStatusCaption, PrStatusChip } from './PrStatusChip';

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const status = (extra: Partial<PrStatus> = {}): PrStatus => ({
  url: 'https://github.com/o/r/pull/12',
  repo: 'o/r',
  number: 12,
  title: 'Twelve',
  state: 'open',
  checks: 'none',
  mergedAt: null,
  fetchedAt: iso(180_000),
  checkedAt: iso(180_000),
  error: null,
  ...extra,
});

describe('PrStatusChip', () => {
  it('colours the state: open green, draft grey, merged purple, closed red', () => {
    expect(renderStatic(<PrStatusChip status={status()} />)).toContain('bg-green-chip text-green-text');
    expect(renderStatic(<PrStatusChip status={status({ state: 'draft' })} />)).toContain('bg-chip text-fg-body');
    expect(renderStatic(<PrStatusChip status={status({ state: 'merged' })} />)).toContain(
      'bg-purple-chip text-purple-text',
    );
    const closed = renderStatic(<PrStatusChip status={status({ state: 'closed' })} />);
    expect(closed).toContain('bg-red-bg text-red-text');
    expect(closed).toContain('>closed</span>');
  });

  it('shows a CI dot while open / draft, with the result in the label and tooltip', () => {
    const failed = renderStatic(<PrStatusChip status={status({ checks: 'failure' })} />);
    expect(failed).toContain('aria-label="PR #12 open, checks failed"');
    expect(failed).toContain('bg-red');
    expect(failed).toContain('data-tip="Open · Checks failed, updated 3m ago"');
    const pending = renderStatic(<PrStatusChip status={status({ checks: 'pending', state: 'draft' })} />);
    expect(pending).toContain('bg-amber');
    expect(pending).toContain('outline-1 outline-offset-[1.5px] outline-amber');
    expect(failed).not.toContain('outline-1');
    expect(renderStatic(<PrStatusChip status={status({ checks: 'success' })} />)).toContain(
      'aria-label="PR #12 open, checks passed"',
    );
    const none = renderStatic(<PrStatusChip status={status()} />);
    expect(none).toContain('aria-label="PR #12 open"');
    // no CI result: the dot takes the state's own colour, never ringed
    expect(none).toContain('rounded-full bg-green');
    expect(none).not.toContain('outline-1');
    // merged: no CI dot even with a stored result
    expect(renderStatic(<PrStatusChip status={status({ state: 'merged', checks: 'failure' })} />)).toContain(
      'aria-label="PR #12 merged"',
    );
  });

  it('is a muted "unknown" with the error as tooltip when never fetched successfully', () => {
    const html = renderStatic(
      <PrStatusChip
        status={status({ checkedAt: null, error: 'Pull request not found (or token lacks access): o/r#12' })}
      />,
    );
    expect(html).toContain('>unknown</span>');
    expect(html).toContain('aria-label="PR #12 status unknown"');
    expect(html).toContain('data-tip="Last refresh failed: Pull request not found (or token lacks access): o/r#12"');
    // Data ring (mono) in muted text
    expect(html).toContain('font-mono');
    expect(html).toContain('text-muted');
    expect(html).toContain('shadow-[inset');
  });

  it('keeps the last good state and adds the error to the tooltip', () => {
    expect(prStatusTip(status({ state: 'merged', error: 'boom' }), NOW)).toBe(
      'Merged, updated 3m ago\nLast refresh failed: boom',
    );
  });
});

describe('PrRollupChip', () => {
  it('renders the rollup state with the CI dot, nothing without one', () => {
    expect(renderStatic(<PrRollupChip state={null} checks={null} />)).toBe('');
    expect(renderStatic(<PrRollupChip />)).toBe('');
    const html = renderStatic(<PrRollupChip state="open" checks="failure" />);
    expect(html).toContain('aria-label="Pull requests: open, checks failed"');
    expect(html).toContain('bg-red');
    expect(html).toContain('font-semibold');
    expect(renderStatic(<PrRollupChip state="open" checks="pending" />)).toContain('outline-1');
    expect(renderStatic(<PrRollupChip state="merged" checks={null} />)).toContain('aria-label="Pull requests: merged"');
  });
});

describe('PrStatusCaption', () => {
  it('says the CI result and the age in muted text, failed checks in red', () => {
    const passed = renderStatic(<PrStatusCaption status={status({ checks: 'success' })} />);
    expect(passed).toContain('Checks passed · updated 3m ago');
    expect(passed).toContain('text-muted');
    const failed = renderStatic(<PrStatusCaption status={status({ checks: 'failure' })} />);
    expect(failed).toContain('Checks failed · updated 3m ago');
    expect(failed).toContain('text-red-text');
  });

  it('shows only the age once merged, and the error for an unknown row', () => {
    const merged = renderStatic(<PrStatusCaption status={status({ state: 'merged', checks: 'failure' })} />);
    expect(merged).toContain('>updated 3m ago<');
    expect(merged).not.toContain('text-red-text');
    expect(renderStatic(<PrStatusCaption status={status({ checkedAt: null, error: 'not found' })} />)).toContain(
      '>not found<',
    );
  });
});
