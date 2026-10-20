import { describe, expect, it } from 'vitest';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { historyLabel } from '@/components/task/NotesSection';
import { renderStatic } from '@/test/renderStatic';
import { HandoffDodSection, handoffPlaceholder } from './HandoffDodSection';

describe('handoffPlaceholder / historyLabel', () => {
  it('counts the DoD items', () => {
    expect(handoffPlaceholder(0)).toBe(
      'Filled in by the agent when the task is done: what changed, which files, what remains.',
    );
    expect(handoffPlaceholder(1)).toContain(', and the 1 Definition of Done item it confirmed.');
    expect(handoffPlaceholder(3)).toContain(', and the 3 Definition of Done items it confirmed.');
  });

  it('labels the notes history link', () => {
    expect(historyLabel(undefined)).toBe('History');
    expect(historyLabel(1)).toBe('History · 1 version');
    expect(historyLabel(0)).toBe('History · 0 versions');
  });
});

describe('HandoffDodSection', () => {
  const summary = {
    changed: 'Did the thing',
    files: ['a.ts'],
    remaining: '',
    agentName: 'agent-1',
    createdAt: new Date().toISOString(),
  };

  it('shows the previous handoff of an open task', () => {
    const html = renderStatic(<HandoffDodSection task={{ status: 'in_progress', summary } as unknown as TaskDetail} />);
    expect(html).toContain('<section aria-labelledby="handoff-heading"');
    expect(html).toContain('>Previous handoff</h3>');
    expect(html).toContain('Did the thing');
    expect(html).toContain('>Files (1)</h3>');
    expect(html).toContain('>nothing</p>');
    expect(html).toContain('by agent-1 · <time');
  });
});
