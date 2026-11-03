import type { Decision } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { DecisionInboxRow } from './DecisionInboxRow';

const NOW = Date.parse('2026-10-13T10:00:00.000Z');

const d = {
  id: 'd1',
  projectId: 'p1',
  number: 7,
  title: 'Use SQLite for the queue',
  status: 'proposed',
  agentName: 'worker-1',
  userName: null,
  taskId: null,
  taskTitle: null,
  createdAt: '2026-10-13T09:56:00.000Z',
} as Decision;

const render = (extra: Record<string, unknown> = {}) =>
  renderStatic(
    <DecisionInboxRow decision={d} projectName="AWM" href="/inbox?decision=d1" selected={false} now={NOW} {...extra} />,
  );

describe('DecisionInboxRow', () => {
  it('shows the ADR chip, title, proposer, project and Accept / Reject', () => {
    const html = render();
    expect(html).toContain('ADR-7');
    expect(html).toContain('Use SQLite for the queue');
    expect(html).toContain('worker-1');
    expect(html).toContain('AWM');
    expect(html).toMatch(/<button[^>]*>Accept<\/button>/);
    expect(html).toMatch(/<button[^>]*>Reject<\/button>/);
    expect(html).toContain('href="/inbox?decision=d1"');
  });

  it('after the verdict: check + label in a status region instead of the buttons', () => {
    const html = render({ verdictLabel: 'Accepted' });
    expect(html).toMatch(/role="status"[^>]*>[\s\S]*Accepted/);
    expect(html).not.toMatch(/<button[^>]*>Reject<\/button>/);
  });

  it('selected row carries aria-current', () => {
    expect(render({ selected: true })).toContain('aria-current="true"');
  });
});
