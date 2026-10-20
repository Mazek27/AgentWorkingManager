import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { testDecision as dec } from '@/test/decisions';
import { renderStatic } from '@/test/renderStatic';
import { DecisionsPanel, emptyDecisionsText } from './DecisionsPanel';

describe('DecisionsPanel', () => {
  it('lists the decisions newest first with the status filter, counts and Propose decision', () => {
    const data = [
      dec(1, 'superseded', { supersededByNumber: 3 }),
      dec(2, 'proposed'),
      dec(3, 'accepted', { supersedesNumber: 1 }),
    ];
    const html = renderStatic(<DecisionsPanel projectId="p1" />, { data: [[keys.decisionsFor('p1'), data]] });
    expect(html).toContain('id="decisions"');
    expect(html).toContain('>Decisions</h2>');
    expect(html).toContain('>Propose decision</button>');
    expect(html).toContain('3 ADRs');
    expect(html).toContain('aria-label="Decision status"');
    expect(html).toContain('All · 3');
    expect(html).toContain('Proposed · 1');
    expect(html).toContain('Rejected / superseded · 1');
    const order = ['id="adr-3"', 'id="adr-2"', 'id="adr-1"'].map((s) => html.indexOf(s));
    expect(order[0]).toBeGreaterThan(-1);
    expect(order[1]).toBeGreaterThan(order[0]!);
    expect(order[2]).toBeGreaterThan(order[1]!);
    expect(html).toContain('supersedes ADR-1');
    expect(html).toContain('superseded by ADR-3');
  });

  it('shows the empty state without decisions (no filter)', () => {
    const html = renderStatic(<DecisionsPanel projectId="p1" />, { data: [[keys.decisionsFor('p1'), []]] });
    expect(html).toContain(emptyDecisionsText('all', 0));
    expect(html).not.toContain('aria-label="Decision status"');
    expect(emptyDecisionsText('proposed', 3)).toBe('No proposals waiting for a verdict.');
  });
});
