import { renderToStaticMarkup } from 'react-dom/server';
import { Link, MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { cn } from '@/lib/utils';
import {
  btn,
  btnDanger,
  btnGhostPurple,
  btnIcon,
  btnLink,
  btnPrimary,
  btnPrimaryLg,
  btnPurple,
} from '@/test/referenceClasses';
import { Button, buttonVariants } from './Button';

/** Class set after tailwind-merge (the lib/ui strings carry both `font-medium` and `font-semibold`; CSS order made 600 win). */
const set = (s: string) => new Set(cn(s).split(/\s+/).filter(Boolean));

describe('Button', () => {
  it('variants reproduce the lib/ui.ts button strings', () => {
    expect(set(buttonVariants())).toEqual(set(btn));
    expect(set(buttonVariants({ variant: 'primary' }))).toEqual(set(btnPrimary));
    expect(set(buttonVariants({ variant: 'danger' }))).toEqual(set(btnDanger));
    expect(set(buttonVariants({ variant: 'purple' }))).toEqual(set(btnPurple));
    expect(set(buttonVariants({ variant: 'ghostPurple' }))).toEqual(set(btnGhostPurple));
    expect(set(buttonVariants({ variant: 'link' }))).toEqual(set(btnLink));
    expect(set(buttonVariants({ variant: 'icon' }))).toEqual(set(btnIcon));
    // primary + lg = btnPrimaryLg (tailwind-merge drops the replaced min-h / padding).
    expect(set(buttonVariants({ variant: 'primary', size: 'lg' }))).toEqual(set(btnPrimaryLg));
  });

  it('sizes replace the padding / text size of the variant', () => {
    const xs = buttonVariants({ size: 'xs' });
    expect(xs).toContain('px-2 py-0.5 text-xs');
    expect(xs).not.toMatch(/\bpx-3\b|py-\[7px\]|text-\[13px\]/);
    const sm = buttonVariants({ variant: 'primary', size: 'sm' });
    expect(sm).toContain('min-h-0 px-3 py-1.5');
    expect(sm).not.toMatch(/\bmin-h-9\b|\bpx-3\.5\b|\bpy-2\b/);
  });

  it('ghost tone tints only the pressed state and wins over aria-pressed:bg-bg', () => {
    const green = buttonVariants({ variant: 'ghost', size: 'xs', tone: 'green' });
    expect(green).toContain('aria-pressed:bg-green-chip');
    expect(green).toContain('aria-pressed:text-green-text');
    expect(green).toContain('aria-pressed:font-semibold');
    expect(green).not.toContain('aria-pressed:bg-bg');
    const red = buttonVariants({ variant: 'ghost', size: 'xs', tone: 'red' });
    expect(red).toContain('aria-pressed:bg-red-bg');
    expect(red).toContain('aria-pressed:text-red-text');
    expect(red).not.toContain('aria-pressed:bg-bg');
  });

  it('ghost has no border or fill until hovered and marks aria-pressed toggles', () => {
    const ghost = buttonVariants({ variant: 'ghost' });
    expect(ghost).not.toMatch(/(^|\s)border(\s|$)|border-line-input|bg-surface/);
    expect(ghost).toContain('hover:bg-bg');
    expect(ghost).toContain('aria-pressed:bg-bg');
    expect(ghost).toContain('aria-pressed:font-semibold');
    const xs = buttonVariants({ variant: 'ghost', size: 'xs' });
    expect(xs).toContain('px-2 py-0.5 text-xs');
    expect(xs).not.toMatch(/\bpx-3\b|py-\[7px\]|text-\[13px\]/);
    const html = renderToStaticMarkup(
      <Button variant="ghost" size="xs" aria-pressed>
        For
      </Button>,
    );
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('hover:bg-bg');
  });

  it('defaults to type="button", keeps an explicit type, merges className', () => {
    expect(renderToStaticMarkup(<Button>Save</Button>)).toContain('type="button"');
    expect(renderToStaticMarkup(<Button type="submit">Save</Button>)).toContain('type="submit"');
    expect(renderToStaticMarkup(<Button className="shrink-0">Save</Button>)).toContain('shrink-0');
  });

  it('asChild renders the child (a Link) with the button look and no type', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Button asChild variant="ghostPurple">
          <Link to="/inbox">Answer in Inbox</Link>
        </Button>
      </MemoryRouter>,
    );
    expect(html).toMatch(/^<a /);
    expect(html).toContain('href="/inbox"');
    expect(html).toContain('border-purple-border');
    expect(html).not.toContain('type=');
  });
});
