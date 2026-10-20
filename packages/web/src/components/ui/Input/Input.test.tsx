import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Textarea } from '@/components/ui/Textarea';
import { cn } from '@/lib/utils';
import { input, inputMono } from '@/test/referenceClasses';
import { Input, inputVariants } from './Input';

const set = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

describe('Input / Textarea', () => {
  it('default = lib/ui input; mono = inputMono (tailwind-merge keeps text-xs)', () => {
    expect(set(inputVariants())).toEqual(set(input));
    expect(set(inputVariants({ mono: true }))).toEqual(set(cn(inputMono)));
  });

  it('sizes and inline replace padding / text size / width', () => {
    expect(inputVariants({ size: 'sm' })).toContain('py-[7px] text-[13px]');
    expect(inputVariants({ size: 'sm' })).not.toMatch(/\bpy-2\b|\btext-sm\b/);
    expect(inputVariants({ size: 'xs' })).toContain('py-1 text-xs');
    expect(inputVariants({ inline: true })).toContain('w-auto');
    expect(inputVariants({ inline: true })).not.toContain('w-full');
  });

  it('renders native elements with the classes; htmlSize is the native size attribute', () => {
    const html = renderToStaticMarkup(<Input id="q" size="sm" htmlSize={8} placeholder="Search" />);
    expect(html).toMatch(/^<input/);
    expect(html).toContain('id="q"');
    expect(html).toContain('size="8"');
    expect(html).toContain('text-[13px]');
    const area = renderToStaticMarkup(<Textarea rows={3} mono defaultValue="x" />);
    expect(area).toMatch(/^<textarea/);
    expect(area).toContain('font-mono');
  });
});
