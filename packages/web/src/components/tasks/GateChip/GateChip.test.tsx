import { renderToStaticMarkup } from 'react-dom/server';
import type { GateCheck } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { GateChip } from './GateChip';

const gateCheck = (results: GateCheck['results'], extra: Partial<GateCheck> = {}): GateCheck => ({
  checkedAt: '2026-10-13T00:00:00.000Z',
  step: 'push',
  sha: 'abcdef1234567890abcdef1234567890abcdef12',
  base: 'origin/main',
  dirty: false,
  mode: 'warn',
  ok: !results.some((r) => r.status === 'fail'),
  results,
  ...extra,
});

describe('GateChip', () => {
  it('is green "gates ok" when nothing failed', () => {
    const html = renderToStaticMarkup(<GateChip check={gateCheck([{ gate: 'size', status: 'pass', detail: '10 lines, 1 file' }])} />);
    expect(html).toContain('gates ok');
    expect(html).toContain('bg-green-chip');
    expect(html).toContain('abcdef1 vs origin/main');
  });

  it('is red with the failed count and their details in the tooltip', () => {
    const html = renderToStaticMarkup(
      <GateChip
        check={gateCheck([
          { gate: 'size', status: 'fail', detail: '812 changed lines' },
          { gate: 'build', status: 'fail', detail: 'exit 2 in 12 s' },
          { gate: 'test', status: 'skip', detail: 'build failed' },
        ])}
      />,
    );
    expect(html).toContain('gates 2 failed');
    expect(html).toContain('bg-red-bg');
    expect(html).toContain('size: 812 changed lines; build: exit 2 in 12 s');
  });

  it('is neutral when every gate was skipped, nothing without a check', () => {
    const html = renderToStaticMarkup(<GateChip check={gateCheck([{ gate: 'build', status: 'skip', detail: 'disabled' }])} />);
    expect(html).toContain('gates skipped');
    expect(html).toContain('bg-chip');
    expect(renderToStaticMarkup(<GateChip check={null} />)).toBe('');
    expect(renderToStaticMarkup(<GateChip check={gateCheck([], { step: 'manual' })} />)).toBe('');
  });
});
