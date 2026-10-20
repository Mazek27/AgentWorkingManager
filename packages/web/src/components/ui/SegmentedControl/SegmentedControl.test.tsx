import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { tabsTriggerVariants } from '@/components/ui/Tabs';
import { SegmentedControl } from './SegmentedControl';

describe('SegmentedControl', () => {
  const options = [
    { id: 'open', label: 'Open · 3' },
    { id: 'answered', label: 'Answered', tip: 'Answered questions (a)' },
  ] as const;

  it('is a Radix tablist whose active tab is aria-selected (one element: no extra Tabs root wrapper)', () => {
    const html = renderToStaticMarkup(
      <SegmentedControl
        options={options}
        value="answered"
        onChange={() => {}}
        aria-label="Questions"
        className="self-start"
      />,
    );
    expect(html).toMatch(/^<div[^>]*role="tablist"/);
    expect(html).toContain('aria-label="Questions"');
    expect(html).toContain('self-start');
    const tabs = [...html.matchAll(/<button[^>]*>/g)].map((m) => m[0]);
    expect(tabs).toHaveLength(2);
    expect(tabs[0]).toContain('role="tab"');
    expect(tabs[0]).toContain('aria-selected="false"');
    expect(tabs[1]).toContain('aria-selected="true"');
    // The active tab is styled explicitly (a Tip around a trigger overwrites data-state).
    expect(tabs[1]).toContain('bg-surface font-semibold text-fg shadow-sm');
    expect(tabs[0]).toContain('text-fg-body hover:text-fg');
  });

  it('an option tip becomes a tooltip (data-tip), never title=', () => {
    const html = renderToStaticMarkup(
      <SegmentedControl options={options} value="open" onChange={() => {}} aria-label="Questions" />,
    );
    expect(html).toContain('data-tip="Answered questions (a)"');
    expect(html).not.toContain('title=');
  });

  it('styles the active tab as a white surface with weight 600 and the rest as plain text (segTab)', () => {
    expect(tabsTriggerVariants({ active: true })).toContain('bg-surface');
    expect(tabsTriggerVariants({ active: true })).toContain('font-semibold');
    expect(tabsTriggerVariants({ active: false })).not.toContain('bg-surface');
    expect(tabsTriggerVariants({ active: false })).toContain('text-fg-body');
  });
});
