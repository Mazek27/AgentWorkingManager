import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DRAG_HANDLE_TIP, DragHandle, DragHandleProvider, type HandleProps } from './DragHandle';

const handle = {
  attributes: {
    role: 'button',
    tabIndex: 0,
    'aria-describedby': 'dnd-instructions',
    'aria-disabled': false,
    'aria-pressed': undefined,
    'aria-roledescription': 'sortable',
  },
  listeners: {},
  setActivatorNodeRef: () => {},
} as unknown as HandleProps;

describe('DragHandle', () => {
  it('renders nothing outside a sortable item', () => {
    expect(renderToStaticMarkup(<DragHandle />)).toBe('');
  });

  it('renders the Reorder button with the dnd-kit attributes and the default tooltip', () => {
    const html = renderToStaticMarkup(
      <DragHandleProvider value={handle}>
        <DragHandle className="-ml-2" />
      </DragHandleProvider>,
    );
    expect(html).toContain('aria-label="Reorder"');
    expect(html).toContain('aria-roledescription="sortable"');
    expect(html).toContain(`data-tip="${DRAG_HANDLE_TIP}"`);
    expect(html).toContain('-ml-2');
    expect(html).not.toContain('title=');
  });
});
