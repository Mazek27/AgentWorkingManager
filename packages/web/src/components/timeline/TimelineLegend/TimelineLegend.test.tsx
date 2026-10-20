import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { TimelineLegend } from './TimelineLegend';

describe('TimelineLegend', () => {
  it('names the bar tones, the idle gap and the now line', () => {
    const html = renderStatic(<TimelineLegend />);
    for (const text of ['In progress', 'Done', 'Waiting on human', 'Blocked', 'Idle gap', 'Now'])
      expect(html).toContain(text);
    for (const cls of ['bg-accent', 'bg-green', 'bg-purple', 'bg-amber', 'bg-red']) expect(html).toContain(cls);
    expect(html).toContain('repeating-linear-gradient(45deg');
    expect(html).not.toContain('rotate-45');
    expect(html.match(/size-1.5 rounded-full/g)).toHaveLength(4);
  });
});
