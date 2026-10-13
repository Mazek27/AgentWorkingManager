import { describe, expect, it } from 'vitest';
import type { Agent, Worker } from '@awm/shared';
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
  registeredAt: iso(3_600_000),
  lastSeenAt: iso(5_000),
  staleAt: null,
  removedAt: null,
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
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
