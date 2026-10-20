import type { DecisionVoter } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { testDecision as dec } from '@/test/decisions';
import { renderStatic } from '@/test/renderStatic';
import { DecisionVoterList, DecisionVotersPopover } from './DecisionVotersPopover';

const NOW = Date.parse('2026-10-09T12:00:00.000Z');

const voter = (over: Partial<DecisionVoter>): DecisionVoter => ({
  voterKind: 'agent',
  voterId: 'a1',
  voterName: 'alice',
  vote: 'for',
  createdAt: '2026-10-09T11:00:00.000Z',
  updatedAt: '2026-10-09T11:30:00.000Z',
  ...over,
});

describe('DecisionVotersPopover', () => {
  it('renders the for / against chip as a popover trigger with the tally as tip and name', () => {
    const html = renderStatic(
      <DecisionVotersPopover decision={dec(2, 'proposed', { votes: { for: 3, against: 1, mine: null } })} now={NOW} />,
    );
    expect(html).toMatch(/^<button type="button"/);
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Show voters: 3 for · 1 against"');
    expect(html).toContain('data-tip="3 for · 1 against"');
    expect(html).toMatch(/font-mono[^>]*>3 \/ 1<\/span>/);
  });
});

describe('DecisionVoterList', () => {
  it('lists each voter with the vote and when, the anonymous UI owner as You', () => {
    const d = dec(2, 'proposed', { votes: { for: 1, against: 1, mine: 'against' } });
    const html = renderStatic(<DecisionVoterList decision={d} now={NOW} />, {
      data: [
        [
          keys.decisionVoters('p1', 'd2'),
          [voter({}), voter({ voterKind: 'user', voterId: 'ui', voterName: null, vote: 'against' })],
        ],
      ],
    });
    expect(html).toContain('Votes · 1 for · 1 against');
    expect(html).toContain('>alice</span>');
    expect(html).toContain('>You</span>');
    expect(html).toContain('>for</span>');
    expect(html).toContain('>against</span>');
    expect(html).toContain('30m');
  });

  it('says so when nobody voted and while the list loads', () => {
    expect(renderStatic(<DecisionVoterList decision={dec(2, 'proposed')} now={NOW} />)).toContain('No votes yet');
    const loading = renderStatic(
      <DecisionVoterList decision={dec(2, 'proposed', { votes: { for: 1, against: 0, mine: null } })} now={NOW} />,
    );
    expect(loading).toContain('Loading voters');
  });
});
