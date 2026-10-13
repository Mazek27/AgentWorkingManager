import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MARKER_CLASSES } from '@/lib/activity/timeline';
import { TimelineLegend } from './TimelineLegend';

describe('TimelineLegend', () => {
  it('names the bar colours and the marker kinds', () => {
    const html = renderToStaticMarkup(<TimelineLegend />);
    for (const text of ['Agent session', 'UI edits', 'Done', 'Blocked', 'Question', 'In review']) expect(html).toContain(text);
    expect(html).toContain('bg-accent');
    expect(html).toContain('bg-dot-idle');
    for (const cls of Object.values(MARKER_CLASSES)) expect(html).toContain(cls);
    // Dot + word, never chips or diamonds.
    expect(html).not.toContain('rotate-45');
    expect(html).not.toContain('rounded-full px-2');
    expect(html.match(/size-2 rounded-full/g)).toHaveLength(6);
  });
});
