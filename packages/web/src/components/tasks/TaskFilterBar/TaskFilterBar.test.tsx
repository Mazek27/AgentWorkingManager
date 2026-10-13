import { describe, expect, it } from 'vitest';
import type { Agent } from '@awm/shared';
import { EMPTY_FILTERS, type FilterCounts, type UiFilters } from '@/lib/tasks/taskFilters';
import { renderStatic } from '@/test/renderStatic';
import { TaskFilterBar } from './TaskFilterBar';

const counts: FilterCounts = { all: 3, todo: 1, in_progress: 1, blocked: 0, done: 1, orphaned: 0, needsInput: 0, archived: 0 };
const render = (filters: UiFilters, extra: { hideSort?: boolean } = {}) =>
  renderStatic(<TaskFilterBar filters={filters} counts={counts} agents={[]} onChange={() => {}} {...extra} />);

const trigger = (html: string, label: string) =>
  new RegExp(`<button[^>]*aria-label="${label}"[^>]*>.*?</button>`).exec(html)?.[0];

describe('TaskFilterBar sprint', () => {
  it('shows the Sprint select only with sprints or a sprint in the URL; a sprint filter is active', () => {
    expect(trigger(render(EMPTY_FILTERS), 'Sprint')).toBeUndefined();
    const withUrl = render({ ...EMPTY_FILTERS, sprint: 'gone' });
    expect(trigger(withUrl, 'Sprint')).toContain('Unknown sprint');
    expect(withUrl).toContain('>Clear filters<');
    const sprints = [{ id: 's1', name: 'S1', state: 'active', startDate: '2026-10-01' }] as never;
    const html = renderStatic(<TaskFilterBar filters={{ ...EMPTY_FILTERS, sprint: 'none' }} counts={counts} agents={[]} sprints={sprints} onChange={() => {}} />);
    expect(trigger(html, 'Sprint')).toContain('Backlog (no sprint)');
  });
});

describe('TaskFilterBar priority and sort', () => {
  it('has a Priority multi-select (placeholder "All priorities") and a Sort select (board order by default)', () => {
    const html = render(EMPTY_FILTERS);
    expect(trigger(html, 'Priority')).toContain('All priorities');
    expect(trigger(html, 'Priority')).toContain('aria-haspopup="dialog"');
    expect(trigger(html, 'Sort')).toContain('role="combobox"');
    expect(html).toContain('Sort: board order');
    expect(html).not.toContain('>Clear filters<');
  });

  it('summarises the picked priorities; a priority filter is active, the sort alone is not', () => {
    expect(trigger(render({ ...EMPTY_FILTERS, priority: ['p0', 'p1'] }), 'Priority')).toContain('Priority: P0, P1');
    expect(render({ ...EMPTY_FILTERS, priority: ['p0'] })).toContain('>Clear filters<');
    expect(render({ ...EMPTY_FILTERS, sort: 'priority' })).not.toContain('>Clear filters<');
  });

  it('has a Due select (any by default) and a "Sort: due date" option; a due filter is active', () => {
    const html = render(EMPTY_FILTERS);
    expect(trigger(html, 'Due')).toContain('role="combobox"');
    expect(trigger(html, 'Due')).toContain('Any due date');
    expect(html).not.toContain('>Clear filters<');
    const overdue = render({ ...EMPTY_FILTERS, due: 'overdue' });
    expect(trigger(overdue, 'Due')).toContain('Overdue');
    expect(overdue).toContain('>Clear filters<');
    expect(trigger(render({ ...EMPTY_FILTERS, sort: 'due' }), 'Sort')).toContain('Sort: due date');
    expect(render({ ...EMPTY_FILTERS, sort: 'due' })).not.toContain('>Clear filters<');
  });

  it('hideSort drops the Sort select (the board keeps board order)', () => {
    const html = render(EMPTY_FILTERS, { hideSort: true });
    expect(trigger(html, 'Sort')).toBeUndefined();
    expect(trigger(html, 'Priority')).toBeDefined();
  });
});

describe('TaskFilterBar labels', () => {
  const labels = [
    { id: 'l1', projectId: 'p1', name: 'api', color: 'blue' as const, createdAt: '', updatedAt: '' },
    { id: 'l2', projectId: 'p1', name: 'bug', color: 'red' as const, createdAt: '', updatedAt: '' },
  ];
  const withLabels = (filters: UiFilters, list = labels) =>
    renderStatic(<TaskFilterBar filters={filters} counts={counts} agents={[]} labels={list} onChange={() => {}} />);

  it('shows the Labels multi-select only when the project has labels or the URL names one', () => {
    expect(trigger(render(EMPTY_FILTERS), 'Labels')).toBeUndefined();
    expect(trigger(withLabels(EMPTY_FILTERS), 'Labels')).toContain('All labels');
    expect(trigger(withLabels({ ...EMPTY_FILTERS, label: ['gone'] }, []), 'Labels')).toContain('Labels: Unknown label');
  });

  it('summarises the picked labels or "No labels"; a label filter is active', () => {
    const picked = withLabels({ ...EMPTY_FILTERS, label: ['l2', 'l1'] });
    expect(trigger(picked, 'Labels')).toContain('Labels: api, bug');
    expect(picked).toContain('>Clear filters<');
    expect(trigger(withLabels({ ...EMPTY_FILTERS, label: 'none' }), 'Labels')).toContain('No labels');
  });
});

describe('TaskFilterBar role', () => {
  const agent = (role: Agent['role']): Agent => ({
    id: `a-${role ?? 'none'}`,
    name: 'impl',
    projectId: 'p1',
    sessionLabel: null,
    role,
    registeredAt: '',
    lastSeenAt: '',
    staleAt: null,
    removedAt: null,
    pausedAt: null,
    pauseReason: null,
    pausedBy: null,
    stopRequestedAt: null,
    stopReason: null,
  });
  const withAgents = (filters: UiFilters, agents: Agent[]) =>
    renderStatic(<TaskFilterBar filters={filters} counts={counts} agents={agents} onChange={() => {}} />);

  it('shows the Role select only when an agent has a role or the URL names one', () => {
    expect(trigger(withAgents(EMPTY_FILTERS, [agent(null)]), 'Role')).toBeUndefined();
    const html = withAgents(EMPTY_FILTERS, [agent('implementer')]);
    expect(trigger(html, 'Role')).toContain('All roles');
    expect(trigger(html, 'Role')).toContain('role="combobox"');
    const picked = withAgents({ ...EMPTY_FILTERS, role: 'reviewer' }, []);
    expect(trigger(picked, 'Role')).toContain('Role: reviewer');
    expect(picked).toContain('>Clear filters<');
  });
});

const tabCounts: FilterCounts = { all: 4, todo: 1, in_progress: 1, blocked: 1, done: 1, orphaned: 0, needsInput: 0, archived: 0 };
const bar = (extra: Partial<Parameters<typeof TaskFilterBar>[0]> = {}) =>
  renderStatic(<TaskFilterBar filters={EMPTY_FILTERS} counts={tabCounts} agents={[]} onChange={() => {}} {...extra} />);

describe('TaskFilterBar status tabs', () => {
  it('has no "In review" tab without the review gate or tasks in review', () => {
    const html = bar();
    expect(html).toContain('Blocked 1');
    expect(html).not.toContain('In review');
  });

  it('shows "In review" with the review gate, with tasks in review, or while it is the filter', () => {
    expect(bar({ showReview: true })).toContain('In review 0');
    expect(bar({ counts: { ...tabCounts, in_review: 2 } })).toContain('In review 2');
    expect(bar({ filters: { ...EMPTY_FILTERS, status: 'in_review' } })).toContain('In review 0');
  });
});

describe('TaskFilterBar epics', () => {
  const epics = [{ id: 'e1', title: 'Parent tasks' }];
  const withEpics = (filters: UiFilters, list = epics) =>
    renderStatic(<TaskFilterBar filters={filters} counts={counts} agents={[]} epics={list} onChange={() => {}} />);

  it('shows the Epic select and "Epics only" only when the project has epics or the URL names one', () => {
    const none = render(EMPTY_FILTERS);
    expect(trigger(none, 'Epic')).toBeUndefined();
    expect(none).not.toContain('Epics only');
    const html = withEpics(EMPTY_FILTERS);
    expect(trigger(html, 'Epic')).toContain('All tasks');
    expect(html).toContain('Epics only');
    expect(trigger(withEpics({ ...EMPTY_FILTERS, parent: 'none' }), 'Epic')).toContain('Top-level only');
    expect(trigger(withEpics({ ...EMPTY_FILTERS, parent: 'e1' }), 'Epic')).toContain('Epic: Parent tasks');
    expect(trigger(withEpics({ ...EMPTY_FILTERS, parent: 'gone' }, []), 'Epic')).toContain('Unknown epic');
    expect(withEpics({ ...EMPTY_FILTERS, epic: true }, [])).toContain('Epics only');
  });
});
