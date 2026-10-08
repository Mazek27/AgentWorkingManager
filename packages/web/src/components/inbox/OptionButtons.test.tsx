import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OptionButtons } from '@/components/inbox/OptionButtons';

const buttonsOf = (html: string) => [...html.matchAll(/<button[^>]*>/g)].map((m) => m[0]);

describe('OptionButtons', () => {
  it('marks the selected option with aria-pressed and the purple border, one keycap per option', () => {
    const html = renderToStaticMarkup(
      <OptionButtons options={['Skip unmapped labels', 'Create the task']} selected="Create the task" onSelect={() => {}} />,
    );
    const buttons = buttonsOf(html);
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toContain('aria-pressed="false"');
    expect(buttons[0]).not.toContain('border-purple');
    expect(buttons[1]).toContain('aria-pressed="true"');
    expect(buttons[1]).toContain('border-purple');
    expect(html).toMatch(/<kbd[^>]*>1<\/kbd>/);
    expect(html).toMatch(/<kbd[^>]*>2<\/kbd>/);
    expect(html).toContain('role="group"');
  });

  it('has no pressed option without a selection and disables the buttons when read-only', () => {
    const none = renderToStaticMarkup(<OptionButtons options={['A', 'B']} selected={null} onSelect={() => {}} />);
    expect(none).not.toContain('aria-pressed="true"');
    const ro = renderToStaticMarkup(<OptionButtons options={['A', 'B']} selected="A" onSelect={() => {}} readOnly />);
    expect(buttonsOf(ro).every((b) => b.includes('disabled'))).toBe(true);
    expect(buttonsOf(ro)[0]).toContain('aria-pressed="true"');
  });
});
