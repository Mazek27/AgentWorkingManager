import type { Agent, Worker } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { WorkerRunRow } from './WorkerRunRow';

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const agent: Agent = {
  id: 'a1',
  name: 'worker-box-1',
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
};

const run: NonNullable<Worker['currentRun']> = {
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
};

const worker = (over: Partial<Worker> = {}): Worker => ({
  agent,
  projectId: 'p1',
  host: 'box',
  slot: 3,
  pid: 42,
  version: '0.47.0',
  labelId: 'l1',
  labelName: 'ready-for-agent',
  config: { maxAttempts: 4 },
  startedAt: iso(3_600_000),
  stoppedAt: null,
  currentRun: null,
  recentRuns: [],
  ...over,
});

const render = (w: Worker) => renderStatic(<WorkerRunRow worker={w} now={NOW} />);

describe('WorkerRunRow', () => {
  it('shows slot key, title link, phase chip, attempt caption and controls', () => {
    const html = render(worker({ currentRun: run }));
    expect(html).toContain('data-worker="a1"');
    expect(html).toContain('#3');
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('Fix the flaky test');
    expect(html).toContain('data-phase="agent"');
    expect(html).toContain('attempt 2/4');
    expect(html).toContain('box · slot 3 · v0.47.0');
    expect(html).toContain('>Pause<');
  });

  it('shows the task key chip next to the title, outside the link, and hides it without a key', () => {
    const html = render(worker({ currentRun: { ...run, taskKey: 'AWM-12' } }));
    expect(html).toContain('data-task-key');
    expect(html).toContain('AWM-12');
    expect(html).not.toContain('Copy key');
    expect(render(worker({ currentRun: run }))).not.toContain('data-task-key');
  });

  it('captions a finished run with duration and exit code', () => {
    const fin = { ...run, outcome: 'in_review' as const, startedAt: iso(300_000), finishedAt: iso(0), exitCode: 0 };
    const html = render(worker({ currentRun: fin }));
    expect(html).toContain('exit 0');
    expect(html).toContain('attempt 2 · ');
    expect(html).not.toContain('attempt 2/4');
    expect(render(worker({ currentRun: { ...fin, exitCode: null } }))).not.toContain('exit ');
  });

  it('renders a given finished run as a muted sub-row without controls or identity', () => {
    const fin = { ...run, id: 'r0', outcome: 'failed' as const, finishedAt: iso(1000), exitCode: 1, taskKey: 'AWM-9' };
    const html = renderStatic(<WorkerRunRow worker={worker()} now={NOW} run={fin} />);
    expect(html).toContain('data-worker-run="r0"');
    expect(html).toContain('data-outcome="failed"');
    expect(html).toContain('exit 1');
    expect(html).toContain('AWM-9');
    expect(html).not.toContain('>Pause<');
    expect(html).not.toContain('worker-box-1');
  });

  it('shows the outcome chip instead of the phase chip for a finished run', () => {
    const html = render(worker({ currentRun: { ...run, outcome: 'failed', finishedAt: iso(1000) } }));
    expect(html).toContain('data-outcome="failed"');
    expect(html).not.toContain('data-phase=');
  });

  it('reads idle without a run and stopped for a stopped worker without controls', () => {
    expect(render(worker())).toContain('idle');
    const html = render(worker({ stoppedAt: iso(60_000) }));
    expect(html).toContain('>stopped<');
    expect(html).toContain('text-muted');
    expect(html).not.toContain('>Pause<');
  });
});
