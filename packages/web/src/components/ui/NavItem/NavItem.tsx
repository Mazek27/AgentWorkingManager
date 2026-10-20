import { cva } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const navItemCva = cva('flex items-center justify-between gap-2 rounded-ctl px-2.5 text-sm transition-colors', {
  variants: {
    tone: {
      /** Sidebar: 28px min height, focus ring, blue active row. */
      accent: 'min-h-7 py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
      /** SettingsNav (V14 `.ni`): 6px vertical padding (32px row), blue active row like the Sidebar, no wrap. */
      neutral: 'shrink-0 whitespace-nowrap py-1.5',
    },
    active: { true: '', false: '' },
  },
  compoundVariants: [
    { tone: 'accent', active: true, className: 'bg-accent-bg font-semibold text-accent-text' },
    { tone: 'accent', active: false, className: 'text-fg hover:bg-bg' },
    { tone: 'neutral', active: true, className: 'bg-accent-bg font-semibold text-accent-text' },
    { tone: 'neutral', active: false, className: 'text-fg-body hover:bg-bg hover:text-fg' },
  ],
  defaultVariants: { tone: 'accent', active: false },
});

/** Class of a navigation row link (Sidebar `navItemClass`, SettingsNav item). cva only: the element is a `Link`. */
export function navItemVariants(
  opts: { active?: boolean; tone?: 'accent' | 'neutral'; className?: string } = {},
): string {
  return cn(navItemCva({ active: opts.active ?? false, tone: opts.tone }), opts.className);
}
