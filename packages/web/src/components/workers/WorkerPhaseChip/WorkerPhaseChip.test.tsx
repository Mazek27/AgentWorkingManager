import type { WorkerPhase } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { WorkerPhaseChip } from './WorkerPhaseChip';

const NOW = Date.parse('2026-10-13T12:00:00.000Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const run = (phase: WorkerPhase, over = {}) => ({
  phase,
  phaseAt: ago(3),
  lastOutputAt: ago(1),
  outcome: null,
  ...over,
});

describe('WorkerPhaseChip', () => {
  it('shows the phase and the time in it; only the dot pulses while the run is live', () => {
    const html = renderStatic(<WorkerPhaseChip run={run('agent')} now={NOW} />);
    expect(html).toContain('working');
    expect(html).toContain('3m');
    expect(html).toMatch(/size-1\.5 shrink-0 rounded-full bg-accent animate-pulse/);
    expect(html.match(/animate-pulse/g)).toHaveLength(1);
    expect(html).not.toContain('data-silent');
  });
  it('turns amber after 5 minutes without output, keeps the phase label and does not pulse', () => {
    const html = renderStatic(<WorkerPhaseChip run={run('gates', { lastOutputAt: ago(9) })} now={NOW} />);
    expect(html).toContain('data-silent');
    expect(html).toContain('bg-amber-chip');
    expect(html).toContain('rounded-full bg-amber');
    expect(html).toContain('gates');
    expect(html).toContain('no output 9m');
    expect(html).not.toContain('animate-pulse');
  });
  it('does not pulse in terminal phases (in review green, waiting for you purple) or when paused', () => {
    const review = renderStatic(<WorkerPhaseChip run={run('review')} now={NOW} />);
    expect(review).toContain('in review');
    expect(review).toContain('bg-green-chip');
    expect(review).not.toContain('animate-pulse');
    const waiting = renderStatic(<WorkerPhaseChip run={run('waiting', { lastOutputAt: ago(40) })} now={NOW} />);
    expect(waiting).toContain('waiting for you');
    expect(waiting).toContain('bg-purple-chip');
    expect(waiting).toContain('rounded-full bg-purple');
    expect(waiting).not.toContain('data-silent');
    expect(waiting).not.toContain('animate-pulse');
    const paused = renderStatic(<WorkerPhaseChip run={run('paused', { lastOutputAt: ago(40) })} now={NOW} />);
    expect(paused).toContain('paused');
    expect(paused).not.toContain('animate-pulse');
  });
});
