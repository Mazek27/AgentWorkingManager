import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ToggleGroup, ToggleGroupItem, toggleGroupItemVariants } from './ToggleGroup';

describe('ToggleGroup', () => {
  it('single: a radio group, the active radio checked and styled (segment = MarkdownToggle)', () => {
    const html = renderToStaticMarkup(
      <ToggleGroup type="single" aria-label="Notes view" value="raw" onValueChange={() => {}}>
        <ToggleGroupItem value="rendered">Rendered</ToggleGroupItem>
        <ToggleGroupItem value="raw">Raw</ToggleGroupItem>
      </ToggleGroup>,
    );
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('aria-label="Notes view"');
    expect(html).toContain('inline-flex shrink-0 overflow-hidden rounded border border-line');
    const items = [...html.matchAll(/<button[^>]*>/g)].map((m) => m[0]);
    expect(items).toHaveLength(2);
    expect(items[0]).toContain('role="radio"');
    expect(items[0]).toContain('aria-checked="false"');
    expect(items[0]).toContain('text-muted hover:bg-chip');
    expect(items[1]).toContain('aria-checked="true"');
    expect(items[1]).toContain('bg-surface-muted font-medium text-fg');
  });

  it('multiple: toggles with aria-pressed (chip = webhook status chips)', () => {
    const html = renderToStaticMarkup(
      <ToggleGroup type="multiple" variant="chip" aria-label="Statuses" value={['done']} onValueChange={() => {}}>
        <ToggleGroupItem value="todo">To do</ToggleGroupItem>
        <ToggleGroupItem value="done">Done</ToggleGroupItem>
      </ToggleGroup>,
    );
    const items = [...html.matchAll(/<button[^>]*>/g)].map((m) => m[0]);
    expect(items[0]).toContain('aria-pressed="false"');
    expect(items[1]).toContain('aria-pressed="true"');
    expect(items[1]).toContain('bg-primary-btn');
    expect(toggleGroupItemVariants({ variant: 'chip', on: false })).toContain('border-line-input');
  });
});
