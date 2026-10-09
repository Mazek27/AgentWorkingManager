import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DragLine } from './DragLine';

describe('DragLine', () => {
  it('renders nothing without a drag', () => {
    expect(renderToStaticMarkup(<DragLine drag={null} />)).toBe('');
  });

  it('draws the line from the handle to the pointer on a fixed overlay', () => {
    const html = renderToStaticMarkup(<DragLine drag={{ from: 'a', x1: 10, y1: 20, x2: 300, y2: 40, over: 'b' }} />);
    expect(html).toContain('pointer-events-none fixed inset-0');
    expect(html).toContain('x1="10" y1="20" x2="300" y2="40"');
    expect(html).toContain('aria-hidden="true"');
  });
});
