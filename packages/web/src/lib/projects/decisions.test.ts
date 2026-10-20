import { describe, expect, it } from 'vitest';
import { testDecision } from '@/test/decisions';
import {
  acceptedDecisionLines,
  acceptText,
  decisionAnchor,
  decisionFilterCounts,
  matchesDecisionFilter,
  rejectText,
  showVoteChip,
  supersessionText,
  visibleDecisions,
  voteChipText,
  voteNeeded,
  voterLabel,
  voteTip,
  voteTone,
} from './decisions';

const dec = testDecision;

const all = [dec(1, 'superseded'), dec(2, 'accepted'), dec(3, 'proposed'), dec(4, 'rejected'), dec(5, 'accepted')];

describe('decision filters', () => {
  it('matches statuses; closed = rejected or superseded', () => {
    expect(matchesDecisionFilter(dec(1, 'rejected'), 'closed')).toBe(true);
    expect(matchesDecisionFilter(dec(1, 'superseded'), 'closed')).toBe(true);
    expect(matchesDecisionFilter(dec(1, 'accepted'), 'closed')).toBe(false);
    expect(matchesDecisionFilter(dec(1, 'proposed'), 'proposed')).toBe(true);
    expect(matchesDecisionFilter(dec(1, 'proposed'), 'all')).toBe(true);
  });

  it('lists newest first and counts per filter', () => {
    expect(visibleDecisions(all, 'all').map((d) => d.number)).toEqual([5, 4, 3, 2, 1]);
    expect(visibleDecisions(all, 'accepted').map((d) => d.number)).toEqual([5, 2]);
    expect(visibleDecisions(all, 'closed').map((d) => d.number)).toEqual([4, 1]);
    expect(decisionFilterCounts(all)).toEqual({ all: 5, proposed: 1, accepted: 2, closed: 2 });
  });
});

describe('decision texts', () => {
  it('describes supersession in both directions', () => {
    expect(supersessionText(dec(5, 'accepted', { supersedesNumber: 1 }))).toBe('supersedes ADR-1');
    expect(supersessionText(dec(6, 'proposed', { supersedesNumber: 2 }))).toBe('would supersede ADR-2');
    expect(supersessionText(dec(7, 'rejected', { supersedesNumber: 2 }))).toBe('proposed to supersede ADR-2');
    expect(supersessionText(dec(1, 'superseded', { supersededByNumber: 5 }))).toBe('superseded by ADR-5');
    expect(supersessionText(dec(2, 'accepted'))).toBe('');
  });

  it('names the replaced decision in the Accept confirmation and explains Reject', () => {
    expect(acceptText(dec(3, 'proposed'))).toBe(
      'Accept ADR-3 "Title 3"? Agents follow accepted decisions from their next registration.',
    );
    expect(acceptText(dec(6, 'proposed', { supersedesNumber: 2 }))).toContain(
      'It replaces ADR-2, which becomes superseded.',
    );
    expect(rejectText(dec(3, 'proposed'))).toContain('Reject ADR-3 "Title 3"?');
    expect(decisionAnchor(3)).toBe('adr-3');
  });
});

describe('acceptedDecisionLines', () => {
  it('takes only accepted decisions, newest first, as register_agent lines', () => {
    const lines = acceptedDecisionLines([
      dec(1, 'accepted'),
      dec(2, 'proposed'),
      dec(3, 'accepted'),
      dec(4, 'rejected'),
      dec(5, 'superseded'),
    ]);
    expect(lines).toEqual(['ADR-3 Title 3: What we do in two lines', 'ADR-1 Title 1: What we do in two lines']);
    expect(acceptedDecisionLines([])).toEqual([]);
  });
});

describe('vote helpers', () => {
  const votes = (f: number, a: number, mine: 'for' | 'against' | null = null) => ({
    votes: { for: f, against: a, mine },
  });
  it('formats the chip, tip and tone', () => {
    expect(voteChipText(dec(1, 'proposed', votes(3, 1)))).toBe('3 / 1');
    expect(voteTip(dec(1, 'proposed', votes(3, 1)))).toBe('3 for \u00b7 1 against');
    expect(voteTone(dec(1, 'proposed', votes(3, 1)))).toBe('neutral');
    expect(voteTone(dec(1, 'proposed', votes(1, 2)))).toBe('amber');
  });
  it('needs a vote only on a proposal the viewer has not voted on', () => {
    expect(voteNeeded(dec(1, 'proposed'))).toBe(true);
    expect(voteNeeded(dec(1, 'proposed', votes(1, 0, 'for')))).toBe(false);
    expect(voteNeeded(dec(1, 'accepted'))).toBe(false);
  });
  it('hides the chip on decided rows without votes', () => {
    expect(showVoteChip(dec(1, 'proposed'))).toBe(true);
    expect(showVoteChip(dec(1, 'accepted'))).toBe(false);
    expect(showVoteChip(dec(1, 'accepted', votes(2, 0)))).toBe(true);
  });
  it('names a voter, the anonymous UI owner as You', () => {
    expect(voterLabel({ voterKind: 'agent', voterId: 'a1', voterName: 'alice' })).toBe('alice');
    expect(voterLabel({ voterKind: 'user', voterId: 'ui', voterName: null })).toBe('You');
    expect(voterLabel({ voterKind: 'agent', voterId: 'a1', voterName: null })).toBe('a1');
  });
});
