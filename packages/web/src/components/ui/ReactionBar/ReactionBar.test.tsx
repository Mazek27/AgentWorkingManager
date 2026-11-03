import type { ReactionSummary } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { compactCount, ReactionBar, reactionLabel, reactorsText } from './ReactionBar';

const thumbs: ReactionSummary = { emoji: '👍', count: 2, mine: true, by: ['Alice', 'main'] };
const eyes: ReactionSummary = { emoji: '👀', count: 1, mine: false, by: ['reviewer'] };

describe('ReactionBar', () => {
  it('renders every emoji as a toggle in one group, with counts, pressed state and who reacted', () => {
    const html = renderStatic(
      <ReactionBar reactions={[thumbs, eyes]} onToggle={() => {}} label="Reactions to Alice" />,
    );
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Reactions to Alice"');
    expect(html.match(/<button/g)).toHaveLength(4);
    expect(html).toMatch(/aria-pressed="true"[^>]*aria-label="thumbs up, 2 reactions, you reacted"/);
    expect(html).toMatch(/aria-pressed="false"[^>]*aria-label="looking, 1 reaction"/);
    expect(html).toMatch(/aria-pressed="false"[^>]*aria-label="thumbs down, 0 reactions"/);
    expect(html).toContain('data-tip="Alice, main"');
    expect(html).toContain('data-tip="reviewer"');
  });

  it('read-only: only the used emoji, no buttons; nothing at all without reactions', () => {
    const html = renderStatic(<ReactionBar reactions={[eyes]} />);
    expect(html).not.toContain('<button');
    expect(html).toContain('aria-label="looking, 1 reaction"');
    expect(html).not.toContain('thumbs');
    expect(renderStatic(<ReactionBar reactions={[]} />)).toBe('');
  });

  it('marks the buttons aria-disabled while a toggle is pending', () => {
    expect(renderStatic(<ReactionBar reactions={[]} onToggle={() => {}} pending />)).toContain('aria-disabled="true"');
  });

  it('formats counts and reactor lists', () => {
    expect(compactCount(3)).toBe('3');
    expect(compactCount(1234)).toBe('1.2K');
    expect(reactorsText({ count: 12, by: ['a', 'b'] })).toBe('a, b and 10 more');
    expect(reactionLabel('✅', undefined)).toBe('done, 0 reactions');
  });
});
