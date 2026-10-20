import type { GateCheck } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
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
  /** State family (packages/web/CLAUDE.md "Badges: five families"): tint + 600 + a leading dot in the result colour, no mono ring. */
  const expectState = (html: string, chip: string, dot: string) => {
    expect(html).toContain(chip);
    expect(html).toContain('font-semibold');
    expect(html).toContain(`aria-hidden="true" class="size-1.5 shrink-0 rounded-full ${dot}"`);
    expect(html).not.toContain('font-mono');
    expect(html).not.toContain('inset_0_0_0_1px');
  };

  it('is a green State chip "gates ok" when nothing failed', () => {
    const html = renderToStaticMarkup(
      <GateChip check={gateCheck([{ gate: 'size', status: 'pass', detail: '10 lines, 1 file' }])} />,
    );
    expect(html).toContain('gates ok');
    expectState(html, 'bg-green-chip', 'bg-green');
    expect(html).toContain('abcdef1 vs origin/main');
  });

  it('is a red State chip with the failed count and their details in the tooltip', () => {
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
    expectState(html, 'bg-red-bg', 'bg-red');
    expect(html).toContain('size: 812 changed lines; build: exit 2 in 12 s');
  });

  it('is a neutral State chip when every gate was skipped, nothing without a check', () => {
    const html = renderToStaticMarkup(
      <GateChip check={gateCheck([{ gate: 'build', status: 'skip', detail: 'disabled' }])} />,
    );
    expect(html).toContain('gates skipped');
    expectState(html, 'bg-chip', 'bg-col-todo');
    expect(renderToStaticMarkup(<GateChip check={null} />)).toBe('');
    expect(renderToStaticMarkup(<GateChip check={gateCheck([], { step: 'manual' })} />)).toBe('');
  });

  it('is amber "gates stale" when nothing failed but a command changed since the check; red still wins', () => {
    const commands = { build: 'pnpm build', test: 'pnpm test' };
    const passed = gateCheck([{ gate: 'build', status: 'pass', detail: 'exit 0' }], { commands });
    const gates = { buildCommand: 'pnpm build --prod', testCommand: 'pnpm test' };
    const html = renderToStaticMarkup(<GateChip check={passed} gates={gates} />);
    expect(html).toContain('gates stale');
    expectState(html, 'bg-amber-chip', 'bg-amber');
    expect(html).toContain('The build command changed since the gate check at abcdef1');
    expect(
      renderToStaticMarkup(
        <GateChip check={passed} gates={{ buildCommand: 'pnpm build', testCommand: 'pnpm test' }} />,
      ),
    ).toContain('gates ok');
    expect(renderToStaticMarkup(<GateChip check={passed} />)).toContain('gates ok');
    const failed = gateCheck([{ gate: 'build', status: 'fail', detail: 'exit 1' }], { commands });
    expect(renderToStaticMarkup(<GateChip check={failed} gates={gates} />)).toContain('gates 1 failed');
  });
});
