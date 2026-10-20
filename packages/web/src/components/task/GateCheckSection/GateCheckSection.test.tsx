import { DEFAULT_PROJECT_GATES, type GateCheck } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { GateCheckSection, gateLabel } from './GateCheckSection';

const check = (extra: Partial<GateCheck> = {}): GateCheck => ({
  checkedAt: '2026-10-13T00:00:00.000Z',
  step: 'push',
  sha: 'abcdef1234567890abcdef1234567890abcdef12',
  base: 'origin/main',
  dirty: false,
  mode: 'block',
  ok: false,
  results: [
    { gate: 'size', status: 'pass', detail: '120 lines, 4 files' },
    { gate: 'build', status: 'fail', detail: 'exit 2 in 12 s' },
    { gate: 'test', status: 'skip', detail: 'build failed' },
    { gate: 'review', status: 'pass', detail: 'approved' },
  ],
  ...extra,
});

describe('GateCheckSection', () => {
  it('renders nothing without a check', () => {
    expect(renderStatic(<GateCheckSection check={null} />)).toBe('');
  });

  it('shows one row per result (unknown gate names raw), the chip and the footer', () => {
    const html = renderStatic(<GateCheckSection check={check()} project={{ repoUrl: 'https://github.com/o/r' }} />);
    expect(html).toContain('>Gates</h2>');
    expect(html).toContain('gates 1 failed');
    for (const text of [
      'Size',
      'Build',
      'Tests',
      'review',
      'exit 2 in 12 s',
      'aria-label="failed"',
      'aria-label="skipped"',
    ]) {
      expect(html).toContain(text);
    }
    expect(html).toContain('https://github.com/o/r/commit/abcdef1234567890abcdef1234567890abcdef12');
    expect(html).toContain('vs origin/main');
    expect(html).toContain('git push');
    expect(html).not.toContain('uncommitted changes');
  });

  it('flags a check that ran on uncommitted changes', () => {
    expect(renderStatic(<GateCheckSection check={check({ dirty: true })} />)).toContain('uncommitted changes');
  });

  it('flags a check whose build / test command changed since (project.gates); not judged without commands', () => {
    const passed = check({
      ok: true,
      results: [{ gate: 'test', status: 'pass', detail: 'exit 0' }],
      commands: { build: null, test: 'pnpm test' },
    });
    const gates = { ...DEFAULT_PROJECT_GATES, enabled: true, testCommand: 'pnpm test:all' };
    const html = renderStatic(<GateCheckSection check={passed} project={{ gates }} />);
    expect(html).toContain('test command changed since this check');
    expect(html).toContain('gates stale');
    expect(renderStatic(<GateCheckSection check={passed} project={{ gates }} compact />)).toContain(
      'test command changed since this check',
    );
    const same = renderStatic(
      <GateCheckSection check={passed} project={{ gates: { ...gates, testCommand: 'pnpm test' } }} />,
    );
    expect(same).not.toContain('changed since');
    expect(same).toContain('gates ok');
    expect(
      renderStatic(<GateCheckSection check={{ ...passed, commands: undefined }} project={{ gates }} />),
    ).not.toContain('changed since');
  });

  it('compact: the chip and the failed gates only', () => {
    const html = renderStatic(<GateCheckSection check={check()} compact />);
    expect(html).toContain('Gates at abcdef1');
    expect(html).toContain('Build');
    expect(html).not.toContain('120 lines, 4 files');
  });

  it('shows the Review row (also on a stub check with empty results)', () => {
    const review = {
      reviewedAt: '2026-10-13T00:00:00.000Z',
      sha: 'abcdef1234567890abcdef1234567890abcdef12',
      dirty: true,
      verdict: 'pass' as const,
      focus: 'security' as const,
      model: 'opus' as const,
      level: 'medium' as const,
      counts: { confirmed: 0, uncertain: 2, rejected: 1, filed: 0 },
      maxSeverity: 'none' as const,
      agentId: null,
    };
    const stub = check({ step: 'manual', results: [], review });
    const html = renderStatic(<GateCheckSection check={stub} />);
    expect(html).toContain('Review (security, opus)');
    expect(html).toContain('0 confirmed, 2 uncertain');
    expect(html).toContain('abcdef1');
    expect(html).toContain('uncommitted changes');
    expect(html).not.toContain('gates ');
    expect(renderStatic(<GateCheckSection check={stub} compact />)).toContain('Review (security, opus) at abcdef1');
    expect(renderStatic(<GateCheckSection check={check({ results: [] })} />)).toBe('');
  });

  it('labels the known gates', () => {
    expect(gateLabel('protectedPaths')).toBe('Protected paths');
    expect(gateLabel('testChange')).toBe('Test change');
    expect(gateLabel('newGate')).toBe('newGate');
  });
});
