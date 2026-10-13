import type { Agent, OverviewTask } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AgentRow, type AgentRowData } from './AgentRow';

const NOW = Date.parse('2026-10-13T12:00:00.000Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const agent = (over: Partial<Agent> = {}): Agent =>
  ({
    id: 'a1',
    name: 'impl-1',
    projectId: 'p1',
    sessionLabel: null,
    role: null,
    registeredAt: at(3_600_000),
    lastSeenAt: at(5_000),
    staleAt: null,
    removedAt: null,
    pausedAt: null,
    pauseReason: null,
    pausedBy: null,
    stopRequestedAt: null,
    stopReason: null,
    ...over,
  }) as Agent;

const task = (over: Partial<OverviewTask> = {}): OverviewTask =>
  ({
    id: 't1',
    projectId: 'p1',
    projectName: 'AWM',
    title: 'Badge pass',
    status: 'in_progress',
    openQuestions: 0,
    orphaned: false,
    assignedAgent: { name: 'impl-1' },
    subtaskCounts: { total: 4, todo: 1, in_progress: 1, done: 2, blocked: 0 },
    ...over,
  }) as OverviewTask;

const row = (over: Partial<AgentRowData> = {}): AgentRowData => ({
  agent: agent(),
  projectName: 'AWM',
  state: 'live',
  task: task(),
  question: null,
  ...over,
});

const render = (r: AgentRowData) => renderStatic(<AgentRow row={r} now={NOW} />);

describe('AgentRow', () => {
  it('state cell is a dot with the coloured word and the vocabulary tooltip text, no chip', () => {
    const html = render(row());
    expect(html).toContain('Live');
    expect(html).toContain('Live: called the server in the last 2 min');
    expect(html).toContain('text-green-deep');
  });

  it('states idle and stale carry the real thresholds in the dot label', () => {
    expect(render(row({ state: 'idle', agent: agent({ lastSeenAt: at(5 * 60_000) }) }))).toContain('Idle: 2–15 min silent');
    const stale = render(row({ state: 'stale', agent: agent({ staleAt: at(60_000) }) }));
    expect(stale).toContain('Stale: over 15 min silent, its tasks are orphaned');
  });

  it('shows interventions next to the name: paused amber with icon, stopping red with icon, removed neutral', () => {
    const paused = render(row({ agent: agent({ pausedAt: at(60_000), pausedBy: 'Karol' }) }));
    expect(paused).toContain('>paused<');
    expect(paused).toContain('bg-amber-chip');
    expect(paused).not.toContain('>stopping<');
    const stopping = render(row({ agent: agent({ stopRequestedAt: at(60_000) }) }));
    expect(stopping).toContain('>stopping<');
    expect(stopping).toContain('bg-red-bg');
    const removed = render(row({ agent: agent({ removedAt: at(60_000) }) }));
    expect(removed).toContain('>removed<');
  });

  it('current-task cell uses the shared chips: orphaned, blocked with dot, needs input', () => {
    const html = render(row({ task: task({ orphaned: true, openQuestions: 2 }) }));
    expect(html).toContain('>orphaned<');
    expect(html).toContain('needs input (2)');
    const blocked = render(row({ task: task({ status: 'blocked' }) }));
    expect(blocked).toContain('>blocked<');
    expect(blocked).toContain('bg-amber');
    expect(blocked).not.toContain('role="progressbar"');
  });

  it('keeps the subtask progress bar on an in-progress task and "no task" without one', () => {
    expect(render(row())).toContain('role="progressbar"');
    expect(render(row({ task: null }))).toContain('no task');
  });
});
