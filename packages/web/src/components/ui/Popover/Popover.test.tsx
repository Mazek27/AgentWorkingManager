import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Popover, PopoverContent, PopoverTrigger, popoverPanelClass } from './Popover';

describe('Popover', () => {
  it('static markup shows the trigger (dialog popup) only', () => {
    const html = renderToStaticMarkup(
      <Popover>
        <PopoverTrigger>Pick</PopoverTrigger>
        <PopoverContent>panel</PopoverContent>
      </Popover>,
    );
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('data-state="closed"');
    expect(html).not.toContain('panel');
  });

  it('panel class uses AWM tokens only', () => {
    expect(popoverPanelClass).toBe(
      'z-50 rounded-ctl border border-line bg-surface p-1 text-sm text-fg shadow-md outline-none',
    );
  });
});
