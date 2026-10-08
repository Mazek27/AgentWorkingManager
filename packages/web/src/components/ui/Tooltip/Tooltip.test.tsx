import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Tip, TooltipProvider, isKeyboardNavFocus } from './Tooltip';

describe('Tip', () => {
  it('makes the child the trigger: data-tip with the text, closed state, no title, bubble not in static markup', () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <Tip content="Keyboard shortcuts (?)">
          <button type="button" aria-label="Keyboard shortcuts">
            ?
          </button>
        </Tip>
      </TooltipProvider>,
    );
    expect(html).toMatch(/^<button/);
    expect(html).toContain('data-tip="Keyboard shortcuts (?)"');
    expect(html).toContain('data-state="closed"');
    expect(html).toContain('aria-label="Keyboard shortcuts"');
    expect(html).not.toContain('title=');
    expect(html).not.toContain('role="tooltip"');
  });

  it('empty content returns the child unchanged', () => {
    expect(renderToStaticMarkup(<Tip content="">{<span>x</span>}</Tip>)).toBe('<span>x</span>');
    expect(renderToStaticMarkup(<Tip content={undefined}>{<span>x</span>}</Tip>)).toBe('<span>x</span>');
  });

  it('works without a TooltipProvider (falls back to a local one)', () => {
    expect(() => renderToStaticMarkup(<Tip content="tip">{<span>x</span>}</Tip>)).not.toThrow();
  });

  it('wrap puts a disabled trigger in a focusable span that carries the tooltip', () => {
    const html = renderToStaticMarkup(
      <Tip content="Only done tasks can be archived" wrap>
        <button type="button" disabled>
          Archive
        </button>
      </Tip>,
    );
    expect(html).toMatch(/^<span tabindex="0" class="inline-flex" data-tip="Only done tasks can be archived"/);
    expect(html).toContain('<button type="button" disabled="">Archive</button>');
  });

  it('opens on focus only right after a focus-moving key (not when a dialog focuses its first control)', () => {
    expect(isKeyboardNavFocus(10_000, 9_800)).toBe(true);
    expect(isKeyboardNavFocus(10_000, 9_000)).toBe(false);
    expect(isKeyboardNavFocus(10_000, Number.NEGATIVE_INFINITY)).toBe(false);
  });
});
