import type { Effort } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { SubtaskEffortChip } from './SubtaskEffortChip';

const effort = (over: Partial<Effort> = {}): Effort => ({
  seconds: 754,
  inputTokens: 30_000,
  outputTokens: 4_000,
  measuredAt: '2026-10-09T11:55:00.000Z',
  agentId: 'a1',
  ...over,
});

describe('SubtaskEffortChip', () => {
  it('renders nothing without an effort', () => {
    expect(renderStatic(<SubtaskEffortChip effort={null} />)).toBe('');
    expect(renderStatic(<SubtaskEffortChip effort={undefined} plannedModel="opus" />)).toBe('');
  });

  it('is a bare measurement with a clock icon and no "tok"', () => {
    const html = renderStatic(<SubtaskEffortChip effort={effort()} />);
    expect(html).toContain('<svg');
    expect(html).toContain('12m · 34k');
    expect(html).not.toContain('tok');
    expect(html).toContain('aria-label="Effort: 12m · 34k"');
    expect(html).toContain('text-muted');
    expect(html).not.toContain('text-amber-text');
  });

  it('turns amber and says where it ran when the tier differs from the plan', () => {
    const html = renderStatic(
      <SubtaskEffortChip effort={effort({ model: 'claude-opus-4-1' })} plannedModel="sonnet" />,
    );
    expect(html).toContain('12m · 34k · ran on opus');
    expect(html).toContain('text-amber-text');
    expect(html).not.toContain('text-muted');
    expect(html).toContain('aria-label="Effort: 12m · 34k · ran on opus"');
  });

  it('adds nothing for the same tier, an unknown plan or an unknown model', () => {
    for (const html of [
      renderStatic(<SubtaskEffortChip effort={effort({ model: 'claude-sonnet-4-5' })} plannedModel="sonnet" />),
      renderStatic(<SubtaskEffortChip effort={effort({ model: 'claude-opus-4-1' })} plannedModel={null} />),
      renderStatic(<SubtaskEffortChip effort={effort()} plannedModel="opus" />),
    ]) {
      expect(html).not.toContain('ran on');
      expect(html).not.toContain('text-amber-text');
    }
  });
});
