import { type Agent, addDays, type TaskRef } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NeedsInputBadge } from '@/components/tasks/NeedsInputBadge';
import { localToday } from '@/lib/tasks/dueDate';
import { MilestoneNamesContext } from './MilestoneNamesContext';
import { type ChipTask, TaskChips } from './TaskChips';
import { waitingOn } from './waitingOn';

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const agent = (lastSeenMsAgo: number, staleAt: string | null = null): Agent => ({
  id: 'a1',
  name: 'reviewer',
  projectId: 'p1',
  sessionLabel: null,
  role: null,
  description: null,
  registeredAt: iso(3_600_000),
  lastSeenAt: iso(lastSeenMsAgo),
  staleAt,
  removedAt: null,
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
  parentAgentId: null,
});

const task = (extra: Partial<ChipTask> = {}): ChipTask => ({
  id: 't1',
  projectId: 'p1',
  title: 'Session timeline: zoom to range',
  status: 'todo',
  assignedAgentId: null,
  position: 1,
  createdAt: iso(7_200_000),
  updatedAt: iso(60_000),
  dodCheck: null,
  gateCheck: null,
  archivedAt: null,
  externalRef: null,
  deletedAt: null,
  milestoneId: null,
  sprintId: null,
  priority: 'p2',
  subtaskCounts: { total: 0, todo: 0, in_progress: 0, blocked: 0, done: 0 },
  criteriaCounts: { total: 0, done: 0 },
  assignedAgent: null,
  blockedBy: [],
  isReady: true,
  hasNotes: false,
  hasHandoff: true,
  orphaned: false,
  openQuestions: 0,
  prCount: 0,
  prState: null,
  prChecks: null,
  estimate: null,
  subtaskModels: { fable: 0, opus: 0, sonnet: 0, haiku: 0, none: 0 },
  dueDate: null,
  actualMinutes: null,
  labels: [],
  parentId: null,
  childCounts: { total: 0, done: 0 },
  ...extra,
});

const render = (t: ChipTask, opts: { taskIndex?: Map<string, TaskRef>; idleHint?: boolean } = {}) =>
  renderToStaticMarkup(<TaskChips task={t} taskIndex={opts.taskIndex} idleHint={opts.idleHint} />);

describe('TaskChips', () => {
  it('renders nothing for a plain ready task', () => {
    expect(render(task())).toBe('');
  });

  it('shows a park, as an Alert past its deadline, and none on a done task', () => {
    const parked = (deadline: string) => [
      {
        agentId: 'a1',
        agentName: 'reviewer',
        subtaskId: null,
        kind: 'command' as const,
        target: 'tests',
        since: iso(120_000),
        deadline,
        wakeClaimedAt: null,
      },
    ];
    const open = parked(iso(-60_000));
    expect(render(task({ status: 'in_progress', parked: open }))).toContain('>parked 2m<');
    expect(render(task({ status: 'in_progress', parked: parked(iso(60_000)) }))).toContain('parked 2m, overdue<');
    expect(render(task({ status: 'done', parked: open }))).not.toContain('parked');
  });

  it('shows the due-date chip for an open task with a due date, never for a done one', () => {
    const past = addDays(localToday(), -2);
    expect(render(task({ dueDate: past }))).toContain('2d overdue');
    expect(render(task({ dueDate: past, status: 'done' }))).not.toContain('overdue');
  });

  it('shows the priority badge for p0 / p1 / p3, nothing for p2', () => {
    expect(render(task({ priority: 'p0' }))).toMatch(/^<span[^>]*data-tip="Priority: Urgent"[^>]*>P0<\/span>$/);
    expect(render(task({ priority: 'p1' }))).toMatch(/^<span[^>]*>P1<\/span>$/);
    // Alerts come before the priority.
    const withAlert = render(task({ priority: 'p1', openQuestions: 1 }));
    expect(withAlert.indexOf('needs input')).toBeGreaterThan(-1);
    expect(withAlert.indexOf('needs input')).toBeLessThan(withAlert.indexOf('>P1<'));
    expect(render(task({ priority: 'p3' }))).toContain('>P3<');
    expect(render(task({ priority: 'p2' }))).toBe('');
  });

  it('shows up to three label chips in their colours, the rest as "+N" with their names as tooltip', () => {
    const label = (id: string, name: string, color: ChipTask['labels'][number]['color']) => ({ id, name, color });
    const two = render(task({ labels: [label('a', 'api', 'blue'), label('b', 'bug', 'red')] }));
    expect(two).toContain('aria-label="Label: api"');
    expect(two).toContain('bg-accent-chip text-accent-text');
    expect(two).toContain('bg-red-bg text-red-text');
    expect(two).not.toContain('more labels');
    const five = render(
      task({
        labels: [
          label('a', 'api', 'blue'),
          label('b', 'bug', 'red'),
          label('c', 'cli', 'teal'),
          label('d', 'docs', 'pink'),
          label('e', 'ui', 'lime'),
        ],
      }),
    );
    expect(five.match(/aria-label="Label: /g)).toHaveLength(3);
    expect(five).not.toContain('Label: docs');
    expect(five).toMatch(/aria-label="2 more labels"[^>]*data-tip="docs, ui"[^>]*>\+2</);
    const long = render(task({ labels: [label('a', 'a-very-long-label-name', 'gray')] }));
    expect(long).toContain('data-tip="a-very-long-label-name"');
  });

  it('shows "needs input" (purple, 600) only with open questions, with the count above one', () => {
    expect(render(task())).not.toContain('needs input');
    const one = render(task({ openQuestions: 1 }));
    expect(one).toContain('needs input');
    expect(one).toContain('font-semibold');
    expect(one).toContain('bg-purple-chip');
    expect(render(task({ openQuestions: 3 }))).toContain('needs input (3)');
    expect(renderToStaticMarkup(<NeedsInputBadge count={0} />)).toBe('');
  });

  it('shows a pull-request badge with the count only when PRs are linked', () => {
    expect(render(task())).not.toContain('linked PR');
    const one = render(task({ prCount: 1 }));
    expect(one).toContain('aria-label="1 linked PR"');
    expect(one).toContain('data-tip="1 linked PR"');
    expect(one).toContain('<svg');
    expect(render(task({ prCount: 3 }))).toContain('aria-label="3 linked PRs"');
    expect(render(task({ prCount: 1 }))).not.toContain('Pull requests:');
    const rollup = render(task({ prCount: 2, prState: 'open', prChecks: 'pending' }));
    expect(rollup).toContain('aria-label="2 linked PRs"');
    expect(rollup).toContain('aria-label="Pull requests: open, checks pending"');
    // The rollup is a State chip, the count a Data chip (mono ring).
    expect(rollup.indexOf('Pull requests: open')).toBeLessThan(rollup.indexOf('2 linked PRs'));
    expect(one).toMatch(/<span class="[^"]*font-mono[^"]*shadow-\[inset[^"]*"[^>]*aria-label="1 linked PR"/);
    // an older server without the rollup fields
    expect(
      render(task({ prCount: 1, prState: undefined, prChecks: undefined } as unknown as Partial<ChipTask>)),
    ).not.toContain('Pull requests:');
  });

  it('shows a notes icon only when the task has notes', () => {
    expect(render(task())).not.toContain('Has notes');
    const html = render(task({ hasNotes: true }));
    expect(html).toContain('aria-label="Has notes"');
    expect(html).toContain('data-tip="Has notes"');
    expect(html).toContain('<svg');
  });

  it('shows "agent idle" only with idleHint, for an in-progress task whose agent is idle (not live, not stale)', () => {
    const idle = task({ status: 'in_progress', assignedAgent: agent(40 * 60_000) });
    expect(render(idle, { idleHint: true })).toContain('agent idle');
    expect(render(idle)).not.toContain('agent idle');
    expect(render(task({ status: 'in_progress', assignedAgent: agent(1_000) }), { idleHint: true })).not.toContain(
      'agent idle',
    );
    expect(
      render(task({ status: 'in_progress', assignedAgent: agent(40 * 60_000, iso(0)) }), { idleHint: true }),
    ).not.toContain('agent idle');
    expect(render(task({ status: 'todo', assignedAgent: agent(40 * 60_000) }), { idleHint: true })).not.toContain(
      'agent idle',
    );
  });

  it('shows "waiting on N: <titles>" for a not-ready task, naming the open prerequisites from the index', () => {
    const index = new Map<string, TaskRef>([
      ['x', { id: 'x', title: 'Delivery log pagination', status: 'todo' }],
      ['y', { id: 'y', title: 'Already done', status: 'done' }],
    ]);
    const html = render(task({ blockedBy: ['x', 'y'], isReady: false }), { taskIndex: index });
    expect(html).toContain('waiting on 1: Delivery log pagination');
    // Never wider than its cell (the list row's fixed chip track) nor 16rem; the text truncates.
    expect(html).toContain('max-w-[min(100%,16rem)]');
    expect(html).not.toContain('started early');
    expect(render(task({ blockedBy: ['x'], isReady: false }))).toContain('waiting on 1: #x');
    expect(render(task({ blockedBy: ['x'], isReady: true }))).not.toContain('waiting on');
    expect(render(task({ blockedBy: ['x'], isReady: false, status: 'done' }))).not.toContain('waiting on');
    expect(waitingOn({ blockedBy: ['a', 'b', 'c'] }).text).toBe('waiting on 3: #a, #b +1');
  });

  it('flags an in-progress task that is waiting as "started early"', () => {
    expect(render(task({ status: 'in_progress', blockedBy: ['x'], isReady: false }))).toContain('started early');
  });

  it('shows "DoD checked" (neutral Data ring) for a done task whose check is fully confirmed, "DoD c/t" otherwise, nothing without a check', () => {
    const checkedAt = iso(1_000);
    const full = render(
      task({ status: 'done', dodCheck: { checkedAt, items: [{ id: 'd1', text: 'Tests green', confirmed: true }] } }),
    );
    expect(full).toContain('DoD checked');
    expect(full).toMatch(/font-mono[^"]*--color-line-input[^"]*bg-transparent" [^>]*>DoD checked</);
    const partial = render(
      task({
        status: 'done',
        dodCheck: {
          checkedAt,
          items: [
            { id: 'd1', text: 'Tests green', confirmed: true },
            { id: 'd2', text: 'Docs updated', confirmed: false },
          ],
        },
      }),
    );
    expect(partial).toContain('DoD 1/2');
    expect(partial).not.toContain('DoD checked');
    expect(render(task({ status: 'done' }))).not.toContain('DoD');
    // Only done tasks show the DoD chip.
    expect(
      render(task({ status: 'todo', dodCheck: { checkedAt, items: [{ id: 'd1', text: 'x', confirmed: true }] } })),
    ).not.toContain('DoD');
  });

  it('shows the mono GitHub issue chip, the milestone name (from context), archived and orphaned', () => {
    const html = renderToStaticMarkup(
      <MilestoneNamesContext.Provider value={new Map([['m1', 'v1.0']])}>
        <TaskChips
          task={task({
            externalRef: 'github:owner/repo#142',
            milestoneId: 'm1',
            archivedAt: iso(60_000),
            orphaned: true,
            assignedAgent: agent(0, iso(0)),
          })}
        />
      </MilestoneNamesContext.Provider>,
    );
    expect(html).toContain('#142');
    expect(html).toMatch(/<span class="[^"]*font-mono[^"]*"[^>]*data-tip="Linked to GitHub issue[^"]*">#142</);
    expect(html).toContain('v1.0');
    expect(html).toContain('data-tip="Milestone: v1.0"');
    expect(html).toContain('archived');
    expect(html).toContain('orphaned');
    // Unknown milestone id: no chip.
    expect(render(task({ milestoneId: 'm9' }))).toBe('');
  });

  it('shows the auto-resume count for a task that is not done', () => {
    expect(render(task({ status: 'in_progress', autoResumeAttempts: 2 }))).toContain('auto-resumed 2');
    expect(render(task({ status: 'done', autoResumeAttempts: 2 }))).not.toContain('auto-resumed');
  });

  it('shows an Overlap chip for an open task with overlaps, not for a done one', () => {
    const overlaps = [{ otherTaskId: 't2', otherKey: 'AWM-2', otherStatus: 'in_progress' as const }];
    const html = render(task({ status: 'in_progress', overlaps }));
    expect(html).toContain('Overlap: AWM-2');
    expect(html).not.toContain('<a');
    expect(render(task({ status: 'done', overlaps }))).not.toContain('Overlap');
  });

  it('flags a done task with open subtasks', () => {
    expect(
      render(task({ status: 'done', subtaskCounts: { total: 3, todo: 1, in_progress: 0, blocked: 0, done: 2 } })),
    ).toContain('open subtasks');
    expect(
      render(task({ status: 'done', subtaskCounts: { total: 2, todo: 0, in_progress: 0, blocked: 0, done: 2 } })),
    ).toBe('');
  });

  it('flags a done task without a handoff summary only', () => {
    expect(render(task({ status: 'done', hasHandoff: false }))).toContain('no handoff');
    expect(render(task({ status: 'done', hasHandoff: false }))).toContain('data-tip="Done without a handoff summary"');
    expect(render(task({ status: 'done', hasHandoff: true }))).not.toContain('no handoff');
    expect(render(task({ status: 'in_progress', hasHandoff: false }))).not.toContain('no handoff');
  });

  it('shows "Epic d/t" for a task with child tasks', () => {
    expect(render(task())).not.toContain('Epic');
    const html = render(task({ childCounts: { total: 5, done: 2 } }));
    expect(html).toContain('Epic 2/5');
    expect(html).toContain('data-tip="2 of 5 child tasks done"');
  });

  it('shows the parent chip only when the parent is in the index', () => {
    const index = new Map<string, TaskRef>([
      ['e1', { id: 'e1', title: 'Parent tasks with child progress on the board', status: 'in_progress' }],
    ]);
    const html = render(task({ parentId: 'e1' }), { taskIndex: index });
    expect(html).toContain('↑ Parent tasks with child…');
    expect(html).toContain('data-tip="Parent task: Parent tasks with child progress on the board"');
    expect(render(task({ parentId: 'e1' }))).toBe('');
    expect(render(task({ parentId: 'gone' }), { taskIndex: index })).toBe('');
  });
});

describe('TaskChips criteria chip', () => {
  it('shows the acceptance-criteria progress only with criteria', () => {
    const withCriteria = renderToStaticMarkup(<TaskChips task={task({ criteriaCounts: { total: 3, done: 2 } })} />);
    expect(withCriteria).toContain('2/3');
    expect(renderToStaticMarkup(<TaskChips task={task()} />)).not.toContain('Acceptance criteria');
  });
});

describe('TaskChips row order', () => {
  /** Index of each needle in `html`; fails the test when one is missing. */
  const positions = (html: string, needles: string[]) =>
    needles.map((n) => {
      const i = html.indexOf(n);
      expect(i, n).toBeGreaterThan(-1);
      return i;
    });

  it('renders Alert, then Priority, State, Data and Meta chips', () => {
    const html = renderToStaticMarkup(
      <MilestoneNamesContext.Provider value={new Map([['m1', 'v1.0']])}>
        <TaskChips
          task={task({
            priority: 'p1',
            openQuestions: 1,
            prCount: 1,
            prState: 'open',
            prChecks: 'success',
            externalRef: 'github:owner/repo#142',
            estimate: 'M',
            hasNotes: true,
            milestoneId: 'm1',
            archivedAt: iso(60_000),
            childCounts: { total: 3, done: 1 },
            labels: [{ id: 'l1', name: 'api', color: 'blue' }],
          })}
        />
      </MilestoneNamesContext.Provider>,
    );
    const order = positions(html, [
      'needs input', // Alert
      '>P1<', // Priority
      'Pull requests: open', // State
      'est M', // Data
      '>#142<',
      '1 linked PR',
      'Has notes',
      'Epic 1/3', // Meta
      'Milestone: v1.0',
      'Label: api',
      '>archived<',
    ]);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('puts the gate and review chips in the State slot as State chips (dot, no Data ring), before the Data chips', () => {
    const sha = 'abcdef1234567890abcdef1234567890abcdef12';
    const html = renderToStaticMarkup(
      <TaskChips
        task={task({
          prCount: 1,
          prState: 'open',
          prChecks: 'success',
          estimate: 'M',
          gateCheck: {
            checkedAt: '2026-10-13T00:00:00.000Z',
            step: 'push',
            sha,
            base: 'origin/main',
            dirty: false,
            mode: 'warn',
            ok: false,
            results: [{ gate: 'build', status: 'fail', detail: 'exit 1' }],
            review: {
              reviewedAt: '2026-10-13T00:00:00.000Z',
              sha,
              dirty: false,
              verdict: 'pass',
              focus: 'security',
              model: 'opus',
              level: 'medium',
              counts: { confirmed: 0, uncertain: 0, rejected: 0, filed: 0 },
              maxSeverity: 'none',
              agentId: null,
            },
          },
        })}
      />,
    );
    const order = positions(html, ['Pull requests: open', 'gates 1 failed', 'review ok', 'est M']);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Both chips are State: tint + 600 + a leading dot in the result colour, no mono ring.
    const chip = (label: string) =>
      html.slice(
        html.lastIndexOf('<span class=', html.lastIndexOf('<span aria-hidden', html.indexOf(label))),
        html.indexOf(label),
      );
    for (const [label, dot] of [
      ['gates 1 failed', 'bg-red'],
      ['review ok', 'bg-green'],
    ] as const) {
      const c = chip(label);
      expect(c, label).toContain('font-semibold');
      expect(c, label).toContain(`rounded-full ${dot}"`);
      expect(c, label).not.toContain('font-mono');
      expect(c, label).not.toContain('inset_0_0_0_1px');
    }
  });

  it('puts the model mix chip after the estimate and before the due / criteria chips, hidden for a done task', () => {
    const base = {
      estimate: 'M' as const,
      subtaskModels: { fable: 0, opus: 2, sonnet: 1, haiku: 0, none: 0 },
      dueDate: addDays(localToday(), 5),
      criteriaCounts: { total: 2, done: 1 },
    };
    const html = renderToStaticMarkup(<TaskChips task={task(base)} />);
    const order = positions(html, ['est M', '2 opus · 1 sonnet', 'Due ', '1/2']);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(renderToStaticMarkup(<TaskChips task={task({ ...base, status: 'done' })} />)).not.toContain('2 opus');
  });

  it('shows at most two alerts, the rest as a "+N" chip right after them naming the hidden ones', () => {
    const all = task({
      priority: 'p1',
      status: 'in_progress',
      openQuestions: 1,
      dueDate: addDays(localToday(), -3),
      orphaned: true,
      assignedAgent: agent(40 * 60_000),
    });
    const html = render(all, { idleHint: true });
    expect(html).toContain('needs input');
    expect(html).toContain('3d overdue');
    expect(html).not.toMatch(/>orphaned</);
    expect(html).not.toMatch(/>agent idle</);
    expect(html).toMatch(/aria-label="2 more alerts"[^>]*data-tip="Also: orphaned, agent idle"[^>]*>\+2</);
    const order = positions(html, ['needs input', '3d overdue', '>+2<', '>P1<']);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Three alerts: one hidden.
    const three = render(task({ ...all, assignedAgent: null }), { idleHint: true });
    expect(three).toMatch(/aria-label="1 more alert"[^>]*data-tip="Also: orphaned"[^>]*>\+1</);
    // Two alerts: no overflow chip.
    const two = render(task({ openQuestions: 1, orphaned: true }));
    expect(two).toMatch(/>orphaned</);
    expect(two).not.toContain('more alert');
  });

  it('styles the inline Data chips as mono rings and the Meta chips as plain neutral tints', () => {
    const index = new Map<string, TaskRef>([['e1', { id: 'e1', title: 'Parent epic', status: 'in_progress' }]]);
    const html = render(
      task({
        blockedBy: ['x'],
        isReady: false,
        parentId: 'e1',
        childCounts: { total: 2, done: 0 },
        archivedAt: iso(1_000),
      }),
      { taskIndex: index },
    );
    expect(html).toMatch(
      /<span class="[^"]*font-mono[^"]*shadow-\[inset[^"]*"[^>]*><span class="min-w-0 truncate">waiting on 1: #x</,
    );
    for (const text of ['Epic 0/2', '↑ Parent epic', 'archived']) {
      const chip = html.match(new RegExp(`<span class="([^"]*)"[^>]*>${text}<`));
      expect(chip, text).not.toBeNull();
      expect(chip![1]).toContain('bg-chip');
      expect(chip![1]).not.toContain('font-semibold');
      expect(chip![1]).not.toContain('shadow-');
    }
  });
});

describe('TaskChips narrow fold', () => {
  it('renders the `+N` chip as a collapsed button with the folded items in its tip', () => {
    const html = renderToStaticMarkup(
      <TaskChips task={task({ labels: [{ id: 'l1', name: 'web', color: 'blue' }] })} narrow />,
    );
    expect(html).toContain('role="button"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('>+1<');
    expect(html).toContain('Label: web');
  });
});
