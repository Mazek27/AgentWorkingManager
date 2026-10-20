import type { GateCheck, ReviewRecord } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ReviewVerdictChip } from './ReviewVerdictChip';

const SHA = 'abcdef1234567890abcdef1234567890abcdef12';
const review = (extra: Partial<ReviewRecord> = {}): ReviewRecord => ({
  reviewedAt: '2026-10-13T00:00:00.000Z',
  sha: SHA,
  dirty: false,
  verdict: 'pass',
  focus: 'security',
  model: 'opus',
  level: 'medium',
  counts: { confirmed: 0, uncertain: 1, rejected: 2, filed: 0 },
  maxSeverity: 'none',
  agentId: null,
  ...extra,
});
const check = (r: ReviewRecord | null): GateCheck => ({
  checkedAt: '2026-10-13T00:00:00.000Z',
  step: 'manual',
  sha: SHA,
  base: '',
  dirty: false,
  mode: 'warn',
  ok: true,
  results: [],
  review: r,
});
const html = (c: GateCheck | null, latest?: string | null, open = 0) =>
  renderToStaticMarkup(<ReviewVerdictChip check={c} latestCommitSha={latest} openReviewCount={open} />);

describe('ReviewVerdictChip', () => {
  it('is green "review ok" with focus, model and sha in the tip', () => {
    const out = html(check(review()), SHA.slice(0, 7));
    expect(out).toContain('review ok');
    expect(out).toContain('bg-green-chip');
    expect(out).toContain('security review by opus at abcdef1');
  });

  it('is red when the verdict failed', () => {
    const out = html(check(review({ verdict: 'fail', counts: { confirmed: 2, uncertain: 0, rejected: 0, filed: 2 } })));
    expect(out).toContain('review failed');
    expect(out).toContain('bg-red-bg');
    expect(out).toContain('2 confirmed findings');
  });

  it('is red "review: N open" with open review subtasks', () => {
    expect(html(check(review()), SHA, 3)).toContain('review: 3 open');
  });

  it('is amber when a newer commit is linked, or the review was dirty', () => {
    const stale = html(check(review()), '1111111222222233333334444444555555566666');
    expect(stale).toContain('review stale');
    expect(stale).toContain('bg-amber-chip');
    expect(html(check(review({ dirty: true })))).toContain('review uncommitted');
  });

  it('renders nothing without a review', () => {
    expect(html(check(null))).toBe('');
    expect(html(null)).toBe('');
  });
});
