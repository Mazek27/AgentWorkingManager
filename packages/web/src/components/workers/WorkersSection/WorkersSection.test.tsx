import type { Agent, Worker } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { WorkersSection } from './WorkersSection';

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const agent = (id: string, name: string, over: Partial<Agent> = {}): Agent => ({
  id,
  name,
  projectId: 'p1',
  sessionLabel: null,
  role: 'implementer',
  description: null,
  registeredAt: iso(3_600_000),
  lastSeenAt: iso(5_000),
  staleAt: null,
  removedAt: null,
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
  parentAgentId: null,
  ...over,
});

const worker = (a: Agent, over: Partial<Worker> = {}): Worker => ({
  agent: a,
  projectId: 'p1',
  host: 'box',
  slot: 1,
  pid: 42,
  version: '0.47.0',
  labelId: 'l1',
  labelName: 'ready-for-agent',
  config: { maxAttempts: 3 },
  startedAt: iso(3_600_000),
  stoppedAt: null,
  currentRun: null,
  recentRuns: [],
  ...over,
});

const busy = worker(agent('a1', 'worker-box-1'), {
  currentRun: {
    id: 'r1',
    agentId: 'a1',
    projectId: 'p1',
    taskId: 't1',
    attempt: 2,
    phase: 'agent',
    phaseAt: iso(120_000),
    lastOutputAt: iso(10_000),
    branch: 'awm/t1-2',
    worktree: null,
    sessionId: null,
    prUrl: null,
    outcome: null,
    exitCode: null,
    taskKey: null,
    error: null,
    escalated: false,
    startedAt: iso(300_000),
    finishedAt: null,
    taskTitle: 'Fix the flaky test',
  },
});
const idle = worker(agent('a2', 'worker-box-2'), { slot: 2 });
const stopped = worker(agent('a3', 'worker-old-1'), { host: 'old', stoppedAt: iso(60_000) });

const render = (workers: Worker[]) =>
  renderStatic(<WorkersSection now={NOW} />, { data: [[keys.workers(undefined, true), workers]] });

describe('WorkersSection', () => {
  it('collapsible: one bar with counts and aria-expanded, rows hidden', () => {
    const html = renderStatic(<WorkersSection now={NOW} collapsible />, {
      data: [[keys.workers(undefined, true), [busy, idle]]],
    });
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('1 active');
    expect(html).toContain('1 idle');
    expect(html).not.toContain('worker-box-1');
  });

  it('renders nothing while no worker exists', () => {
    expect(render([])).toBe('');
  });

  it('shows state, current task link, phase chip, attempt and the controls', () => {
    const html = render([busy, idle]);
    expect(html).toContain('Workers');
    expect(html).toContain('worker-box-1');
    expect(html).toContain('box · slot 1 · v0.47.0');
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('Fix the flaky test');
    expect(html).toContain('data-phase="agent"');
    expect(html).toContain('attempt 2/3');
    expect(html).toContain('Live');
    expect(html).toContain('>Pause<');
    expect(html).toContain('>Stop<');
    expect(html).toContain('idle');
  });

  it('wraps rows on mobile and hides stopped workers behind a toggle', () => {
    const html = render([busy, stopped]);
    expect(html).toContain('1 running');
    expect(html).toContain('flex-wrap');
    expect(html).not.toContain('md:grid');
    expect(html).toContain('Show stopped (1)');
    expect(html).not.toContain('worker-old-1');
  });

  it('lists recent finished runs as sub-rows and counts them in the header', () => {
    const past = {
      ...busy.currentRun!,
      id: 'r0',
      taskTitle: 'Older task',
      outcome: 'in_review' as const,
      finishedAt: iso(1000),
      exitCode: 0,
    };
    const html = render([{ ...busy, recentRuns: [past] }, idle]);
    expect(html).toContain('1 running · 2 runs');
    expect(html).toContain('data-worker-run="r0"');
    expect(html).toContain('Older task');
    expect(html).toContain('exit 0');
    expect(render([busy, idle])).toContain('1 running · 1 runs');
  });

  it('marks a paused worker and offers Resume', () => {
    const paused = worker(agent('a4', 'worker-box-3', { pausedAt: iso(1000), pausedBy: 'Karol' }), { slot: 3 });
    const html = render([paused]);
    expect(html).toContain('paused');
    expect(html).toContain('>Resume<');
  });
});
