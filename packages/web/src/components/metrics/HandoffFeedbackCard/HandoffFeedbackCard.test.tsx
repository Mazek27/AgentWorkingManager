import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { HandoffFeedbackCard } from './HandoffFeedbackCard';

describe('HandoffFeedbackCard', () => {
  it('renders nothing without ratings', () => {
    expect(renderStatic(<HandoffFeedbackCard stats={undefined} />)).toBe('');
    expect(renderStatic(<HandoffFeedbackCard stats={{ up: 0, down: 0, topReasons: [] }} />)).toBe('');
  });

  it('lists the counts and the reasons of the thumbs down', () => {
    const html = renderStatic(
      <HandoffFeedbackCard stats={{ up: 3, down: 2, topReasons: [{ reason: 'too_long', count: 2 }] }} />,
    );
    expect(html).toContain('Handoff feedback');
    expect(html).toContain('Helpful');
    expect(html).toContain('Not helpful');
    expect(html).toContain('Too long');
  });
});
