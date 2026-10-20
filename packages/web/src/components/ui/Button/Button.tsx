import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

const base =
  'inline-flex items-center justify-center gap-1.5 rounded-ctl font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';

/** The button looks of `lib/ui.ts` (`btn`, `btnPrimary`, ...) as cva variants; class strings copied verbatim. */
const buttonCva = cva('', {
  variants: {
    variant: {
      /** `btn`: white, hairline input border, 13px. */
      secondary: `${base} border border-line-input bg-surface px-3 py-[7px] text-[13px] text-fg hover:bg-bg`,
      /** `btnPrimary`: ink background, 36px tall, weight 600. */
      primary: `${base} min-h-9 bg-primary-btn px-3.5 py-2 text-sm font-semibold text-primary-btn-fg hover:opacity-90`,
      /** `btnDanger`: secondary with the red border and text. */
      danger: `${base} border border-red-button bg-surface px-3 py-[7px] text-[13px] font-semibold text-red-text hover:bg-red-bg`,
      /** `btnPurple`: purple CTA ("Send" on a question card). */
      purple: `${base} min-h-9 bg-purple-text px-3.5 py-2 text-sm font-semibold text-white hover:opacity-90`,
      /** `btnGhostPurple`: "Answer", "Answer in Inbox". */
      ghostPurple: `${base} border border-purple-border bg-surface px-3 py-[7px] text-[13px] font-semibold text-purple-text hover:bg-purple-panel`,
      /** Borderless, transparent until hovered; an `aria-pressed` toggle (For / Against on a decision) keeps the hover fill, weight 600. */
      ghost: `${base} px-3 py-[7px] text-[13px] text-fg-body hover:bg-bg hover:text-fg aria-pressed:bg-bg aria-pressed:font-semibold aria-pressed:text-fg`,
      /** `btnLink`: link-styled header action ("Edit", "Show all"); no box. */
      link: 'inline-flex items-center gap-1 text-[13px] text-accent-text underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:opacity-50',
      /** `btnIcon`: 28px icon button (sidebar footer). */
      icon: 'inline-flex size-7 items-center justify-center rounded-ctl text-muted transition-colors hover:bg-bg hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
      /** Compact bordered button (note history, "Edit notes"). */
      subtle:
        'rounded border border-line-input px-1.5 py-0.5 text-xs text-fg-body hover:bg-bg disabled:cursor-not-allowed disabled:opacity-50',
    },
    size: {
      default: '',
      /** Card-header buttons (`padding 6px 12px`). */
      sm: 'min-h-0 px-3 py-1.5',
      /** Inline row actions (`padding 2px 8px; 12px`). */
      xs: 'min-h-0 px-2 py-0.5 text-xs',
      /** Page-action buttons (New project / New task, mockup V07): 28px tall = 20px line + 2 x 4px padding. */
      compact: 'min-h-7 px-3 py-1 text-[13px] leading-5',
      /** Page actions: 40px tall (`primary` + `lg` = `btnPrimaryLg`). */
      lg: 'min-h-10 px-4 py-[9px]',
    },
    /** Only meaningful on `ghost`: tint of the pressed state (see compoundVariants). */
    tone: { green: '', red: '' },
  },
  compoundVariants: [
    /** Pressed "For": green chip fill (light #ddf3e8 / #0b5e3a, dark #12301f / #8ee2b8). Comes after `aria-pressed:bg-bg`, so tailwind-merge keeps it. */
    { variant: 'ghost', tone: 'green', class: 'aria-pressed:bg-green-chip aria-pressed:text-green-text' },
    /** Pressed "Against": red fill (light #fdeff0 / #8a1c28, dark #3a1418 / #f3a3aa). */
    { variant: 'ghost', tone: 'red', class: 'aria-pressed:bg-red-bg aria-pressed:text-red-text' },
  ],
  defaultVariants: { variant: 'secondary', size: 'default' },
});

export type ButtonVariant = NonNullable<VariantProps<typeof buttonCva>['variant']>;
export type ButtonTone = NonNullable<VariantProps<typeof buttonCva>['tone']>;
export type ButtonSize = NonNullable<VariantProps<typeof buttonCva>['size']>;

/** Class string of a button look, for links and other elements (`<Link className={buttonVariants({ variant: 'primary' })}>`). */
export function buttonVariants(
  opts: { variant?: ButtonVariant | null; size?: ButtonSize | null; tone?: ButtonTone | null; className?: string } = {},
): string {
  return cn(buttonCva({ variant: opts.variant, size: opts.size, tone: opts.tone }), opts.className);
}

export interface ButtonProps extends ComponentProps<'button'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** `ghost` only: pressed (`aria-pressed`) fill, `green` (For) or `red` (Against); unpressed stays transparent. */
  tone?: ButtonTone;
  /** Render the child element (e.g. a router `Link`) with the button look (Radix `Slot`). */
  asChild?: boolean;
}

/** Button with `type="button"` unless `type` is given (no accidental form submits). */
export function Button({ variant, size, tone, asChild = false, className, type, ...props }: ButtonProps) {
  const cls = buttonVariants({ variant, size, tone, className });
  if (asChild) return <Slot.Root className={cls} {...props} />;
  return <button type={type ?? 'button'} className={cls} {...props} />;
}
