import { describe, expect, it } from 'vitest';
import type { WorkerPhase } from '@awm/shared';
import { renderStatic } from '@/test/renderStatic';
import { WorkerPhaseChip } from './WorkerPhaseChip';

const NOW = Date.parse('2026-10-13T12:00:00.000Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const run = (phase: WorkerPhase, over = {}) => ({ phase, phaseAt: ago(3), lastOutputAt: ago(1), outcome: null, ...over });

describe('WorkerPhaseChip', () => {
  it('shows the phase and the time in it, pulsing while running', () => {
    const html = renderStatic(<WorkerPhaseChip run={run('agent')} now={NOW} />);
    expect(html).toContain('working');
    expect(html).toContain('3m');
    expect(html).toContain('animate-pulse');
    expect(html).toContain('size-1.5 shrink-0 rounded-full bg-accent');
    expect(html).not.toContain('data-silent');
  });
  it('turns amber with the silence tip after 5 minutes without output', () => {
    const html = renderStatic(<WorkerPhaseChip run={run('agent', { lastOutputAt: ago(9) })} now={NOW} />);
    expect(html).toContain('data-silent');
    expect(html).toContain('bg-amber-chip');
    expect(html).toContain('rounded-full bg-amber');
    expect(html).not.toContain('animate-pulse');
  });
  it('gives waiting and paused their own tones and no warning', () => {
    const waiting = renderStatic(<WorkerPhaseChip run={run('waiting', { lastOutputAt: ago(40) })} now={NOW} />);
    expect(waiting).toContain('waiting for you');
    expect(waiting).toContain('bg-purple-chip');
    expect(waiting).toContain('rounded-full bg-purple');
    expect(waiting).not.toContain('data-silent');
    const paused = renderStatic(<WorkerPhaseChip run={run('paused', { lastOutputAt: ago(40) })} now={NOW} />);
    expect(paused).toContain('paused');
    expect(paused).not.toContain('animate-pulse');
  });
});
