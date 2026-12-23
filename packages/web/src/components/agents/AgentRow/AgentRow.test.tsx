import type { Agent, OverviewSummaryTask } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AgentRow, type AgentRowData, splitAgentName, splitNameTail } from './AgentRow';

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
    parentAgentId: null,
    ...over,
  }) as Agent;

const task = (over: Partial<OverviewSummaryTask> = {}): OverviewSummaryTask =>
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
  }) as OverviewSummaryTask;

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
    expect(render(row({ state: 'idle', agent: agent({ lastSeenAt: at(5 * 60_000) }) }))).toContain(
      'Idle: 2–15 min silent',
    );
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

  it('shows a subagent as its parent name with the sub id (and session label) on the mono second line', () => {
    expect(splitAgentName('claude-code-7ae344/sub-aa204e5e')).toEqual({
      name: 'claude-code-7ae344',
      sub: 'sub-aa204e5e',
    });
    expect(splitAgentName('impl-1')).toEqual({ name: 'impl-1', sub: null });
    expect(splitAgentName('/x')).toEqual({ name: '/x', sub: null });
    const html = render(row({ agent: agent({ name: 'claude-code-7ae344/sub-aa204e5e', sessionLabel: 'tab 2' }) }));
    expect(html).toContain('>claude-code</span><span class="shrink-0 whitespace-pre">-7ae344<');
    expect(html).toContain('font-mono text-[11px] text-muted">sub-aa204e5e · tab 2<');
    expect(html).toContain('aria-label="Open claude-code-7ae344/sub-aa204e5e"');
  });

  it('keeps Pause / Stop, revealed on row hover on a hovering pointer; session and last seen are captions', () => {
    const html = render(row());
    expect(html).toContain('>Pause<');
    expect(html).toContain('>Stop<');
    expect(html).toContain('[@media(hover:hover)]:group-hover:opacity-100');
    expect(html).toContain('class="text-xs text-muted">');
  });

  it('middle-ellipsizes long names so workers on one host stay distinct (head truncates, tail stays)', () => {
    expect(splitNameTail('impl-1')).toEqual({ head: 'impl-1', tail: '' });
    expect(splitNameTail('worker-buildbox-1')).toEqual({ head: 'worker-buildbox', tail: '-1' });
    expect(splitNameTail('worker-a-very-long-hostname-gpu-runner-01-1')).toEqual({
      head: 'worker-a-very-long-hostname-gpu-runner-01',
      tail: '-1',
    });
    expect(splitNameTail('averyveryverylongname')).toEqual({ head: 'averyveryverylo', tail: 'ngname' });
    expect(splitNameTail('worker-x-verylongsuffix')).toEqual({ head: 'worker-x-verylong', tail: 'suffix' });
    const a = render(row({ agent: agent({ name: 'worker-buildbox-1' }) }));
    const b = render(row({ agent: agent({ id: 'a2', name: 'worker-buildbox-2' }) }));
    expect(a).toContain('<span class="truncate">worker-buildbox</span><span class="shrink-0 whitespace-pre">-1</span>');
    expect(b).toContain('<span class="shrink-0 whitespace-pre">-2</span>');
    expect(render(row())).toContain('<span class="truncate">impl-1</span></span>');
  });
});
