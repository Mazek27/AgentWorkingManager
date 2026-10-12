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
  });
});
