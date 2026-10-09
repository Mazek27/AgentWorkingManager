import { describe, expect, it } from 'vitest';
import type { Decision } from '@awm/shared';
import {
  acceptText,
  decisionAnchor,
  decisionFilterCounts,
  matchesDecisionFilter,
  rejectText,
  supersessionText,
  visibleDecisions,
} from './decisions';

const dec = (number: number, status: Decision['status'], over: Partial<Decision> = {}): Decision => ({
  id: `d${number}`,
  projectId: 'p1',
  number,
  title: `T${number}`,
  context: null,
  decision: 'x',
  consequences: null,
  status,
  supersedesId: null,
  supersedesNumber: null,
  supersededById: null,
  supersededByNumber: null,
  taskId: null,
  taskTitle: null,
  agentId: null,
  agentName: null,
  createdAt: '2026-10-09T10:00:00.000Z',
  updatedAt: '2026-10-09T10:00:00.000Z',
  decidedAt: null,
  ...over,
});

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
    expect(supersessionText(dec(1, 'superseded', { supersededByNumber: 5 }))).toBe('superseded by ADR-5');
    expect(supersessionText(dec(2, 'accepted'))).toBe('');
  });

  it('names the replaced decision in the Accept confirmation and explains Reject', () => {
    expect(acceptText(dec(3, 'proposed'))).toBe('Accept ADR-3 "T3"? Agents follow accepted decisions from their next registration.');
    expect(acceptText(dec(6, 'proposed', { supersedesNumber: 2 }))).toContain('It replaces ADR-2, which becomes superseded.');
    expect(rejectText(dec(3, 'proposed'))).toContain('Reject ADR-3 "T3"?');
    expect(decisionAnchor(3)).toBe('adr-3');
  });
});
