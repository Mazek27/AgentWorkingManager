import { describe, expect, it } from 'vitest';
import type { WorkerRun } from '@awm/shared';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { WorkerRunsCard } from './WorkerRunsCard';

const NOW = Date.parse('2026-10-13T12:00:00.000Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

const run = (over: Partial<WorkerRun>): WorkerRun => ({
  id: 'r1',
  agentId: 'a1',
  projectId: 'p1',
  taskId: 't1',
  attempt: 1,
  phase: 'agent',
  phaseAt: ago(2),
  lastOutputAt: ago(1),
  branch: null,
  worktree: null,
  sessionId: null,
  prUrl: null,
  outcome: null,
  exitCode: null,
  error: null,
  escalated: false,
  startedAt: ago(10),
  finishedAt: null,
  ...over,
});

const render = (runs: WorkerRun[]) =>
  renderStatic(<WorkerRunsCard taskId="t1" now={NOW} />, { data: [[keys.taskWorkerRuns('t1'), runs]] });

describe('WorkerRunsCard', () => {
  it('renders nothing when the task never had a worker run', () => {
    expect(render([])).toBe('');
  });

  it('lists attempts newest first with phase chip, outcome, PR link, error excerpt and escalation', () => {
    const html = render([
      run({ id: 'r2', attempt: 2, branch: 'awm/t1-2' }),
      run({
        id: 'r1',
        attempt: 1,
        phase: 'pr',
        outcome: 'failed',
        error: 'gates failed: tests',
        escalated: true,
        finishedAt: ago(5),
        prUrl: 'https://github.com/o/r/pull/9',
      }),
    ]);
    expect(html).toContain('Worker runs');
    expect(html).toContain('2 attempts');
    expect(html.indexOf('attempt 2')).toBeLessThan(html.indexOf('attempt 1'));
    expect(html).toContain('data-phase="agent"');
    expect(html).toContain('awm/t1-2');
    expect(html).toContain('>failed<');
    expect(html).toContain('data-outcome="failed"');
    expect(html).toContain('>5m<');
    expect(html).toContain('escalated');
    expect(html).toContain('gates failed: tests');
    expect(html).toContain('href="https://github.com/o/r/pull/9"');
    expect(html).toContain('finished');
  });

  it('shows a merged (in_review) run as a green outcome chip with its duration', () => {
    const html = render([run({ outcome: 'in_review', phase: 'review', finishedAt: ago(0), startedAt: ago(42) })]);
    expect(html).toContain('data-outcome="in_review"');
    expect(html).toContain('bg-green-chip');
    expect(html).toContain('>42m<');
    expect(html).not.toContain('data-phase');
  });

  it('shows a live run with the phase chip and no outcome or duration', () => {
    const html = render([run({})]);
    expect(html).toContain('data-phase="agent"');
    expect(html).not.toContain('data-outcome');
  });
});
