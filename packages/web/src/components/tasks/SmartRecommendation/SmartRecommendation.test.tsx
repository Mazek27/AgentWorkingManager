import { describe, expect, it } from 'vitest';
import type { Recommendation } from '@/lib/recommend/recommend';
import { renderStatic } from '@/test/renderStatic';
import { SmartRecommendation } from './SmartRecommendation';

const rec = (taskId: string, signal: 1 | 2 | 3): Recommendation => ({
  taskId,
  key: `AWM-${taskId}`,
  label: `Task ${taskId}`,
  reason: 'Very close match (cosine 0.71)',
  signal,
  status: 'todo',
  milestoneId: 'm1',
  labelIds: [],
});
const noop = () => {};
const render = (props: Partial<Parameters<typeof SmartRecommendation>[0]> = {}) =>
  renderStatic(
    <SmartRecommendation
      recommendations={{ top: rec('a', 3), alternatives: [rec('b', 1)] }}
      relation={null}
      onRelation={noop}
      prefilled={false}
      onPrefill={noop}
      onUndoPrefill={noop}
      {...props}
    />,
  );

describe('SmartRecommendation', () => {
  it('renders nothing without hits', () => {
    expect(render({ recommendations: null })).toBe('');
  });
  it('shows the top task, confidence, actions and an alternatives menu trigger', () => {
    const html = render();
    expect(html).toContain('Task a');
    expect(html).toContain('AWM-a');
    expect(html).toContain('aria-label="Confidence 3 of 3"');
    expect(html).toContain('This is a duplicate');
    expect(html).toContain('Relate');
    expect(html).toContain('milestone / labels');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('Other matches (1)');
  });
  it('offers Undo once a relation or the prefill is chosen', () => {
    const html = render({ relation: { taskId: 'a', kind: 'duplicates' }, prefilled: true });
    expect(html).toContain('Will be marked as a duplicate');
    expect(html).toContain('Undo');
    expect(html).toContain('Undo milestone / labels');
    expect(html).not.toContain('This is a duplicate');
  });
});
