import { cva } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const navItemCva = cva('flex items-center justify-between gap-2 rounded-ctl px-2.5 py-2 text-sm transition-colors', {
  variants: {
    tone: {
      /** Sidebar: 28px min height, focus ring, blue active row. */
      accent: 'min-h-7 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
      /** SettingsNav: grey active row, no wrap. */
      neutral: 'shrink-0 whitespace-nowrap',
    },
    active: { true: '', false: '' },
  },
  compoundVariants: [
    { tone: 'accent', active: true, className: 'bg-accent-bg font-semibold text-accent-text' },
    { tone: 'accent', active: false, className: 'text-fg hover:bg-bg' },
    { tone: 'neutral', active: true, className: 'bg-surface-muted font-semibold text-fg' },
    { tone: 'neutral', active: false, className: 'text-fg-body hover:bg-bg hover:text-fg' },
  ],
  defaultVariants: { tone: 'accent', active: false },
});

/** Class of a navigation row link (Sidebar `navItemClass`, SettingsNav item). cva only: the element is a `Link`. */
export function navItemVariants(opts: { active?: boolean; tone?: 'accent' | 'neutral'; className?: string } = {}): string {
  return cn(navItemCva({ active: opts.active ?? false, tone: opts.tone }), opts.className);
}
