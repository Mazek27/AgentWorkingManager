import { Toggle as TogglePrimitive } from 'radix-ui';
import type { ComponentProps } from 'react';
import { buttonVariants } from '@/components/ui/Button';
import { cn } from '@/lib/utils';

export type ToggleVariant = 'pill' | 'button' | 'chip';
export type ToggleTone = 'neutral' | 'purple';

const PILL =
  'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1.5 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';

/**
 * Class of a toggle in a given state (explicit, like `lib/ui.ts` `pillOutline`, so the pressed look never depends on
 * CSS order): `pill` = outline filter pill ("Show archived", purple "Needs input 2"); `button` = secondary header
 * button, grey when pressed ("Raw Markdown"); `chip` = small status chip (webhook "Only status changes to").
 */
export function toggleVariants(opts: {
  variant?: ToggleVariant;
  tone?: ToggleTone;
  pressed: boolean;
  className?: string;
}): string {
  const { variant = 'pill', tone = 'neutral', pressed, className } = opts;
  let cls: string;
  if (variant === 'button') {
    cls = cn(buttonVariants({ variant: 'secondary', size: 'sm' }), pressed && 'bg-surface-muted font-semibold');
  } else if (variant === 'chip') {
    cls = cn(
      'rounded-full border px-2.5 py-0.5 text-xs font-medium',
      pressed
        ? 'border-primary-btn bg-primary-btn text-primary-btn-fg'
        : 'border-line-input text-fg-body hover:bg-chip',
    );
  } else if (tone === 'purple') {
    cls = `${PILL} border-purple-border ${pressed ? 'bg-purple-chip font-semibold text-purple-text' : 'bg-surface text-purple-text hover:bg-purple-panel'}`;
  } else {
    cls = `${PILL} ${pressed ? 'border-primary-btn bg-primary-btn font-semibold text-primary-btn-fg' : 'border-line-input bg-surface text-fg hover:bg-bg'}`;
  }
  return className ? cn(cls, className) : cls;
}

export interface ToggleProps extends Omit<ComponentProps<typeof TogglePrimitive.Root>, 'pressed' | 'defaultPressed'> {
  /** Controlled: the look is computed from it. */
  pressed: boolean;
  variant?: ToggleVariant;
  tone?: ToggleTone;
}

/** Two-state button (`aria-pressed`, `data-state="on|off"`), Radix Toggle. */
export function Toggle({ pressed, variant, tone, className, type = 'button', ...props }: ToggleProps) {
  return (
    <TogglePrimitive.Root
      type={type}
      pressed={pressed}
      className={toggleVariants({ variant, tone, pressed, className })}
      {...props}
    />
  );
}
