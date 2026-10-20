import { Checkbox as CheckboxPrimitive } from 'radix-ui';
import type { ComponentProps } from 'react';
import { Icon } from '@/components/ui/Icon';
import { cn } from '@/lib/utils';

export type CheckedState = boolean | 'indeterminate';

export interface CheckboxProps
  extends Omit<ComponentProps<typeof CheckboxPrimitive.Root>, 'checked' | 'defaultChecked'> {
  /** Controlled: `'indeterminate'` shows a dash (`aria-checked="mixed"`), e.g. a partly selected "select all". */
  checked: CheckedState;
}

/**
 * Tri-state checkbox (Radix Checkbox: a `button role="checkbox"`, Space toggles). Controlled only; read `shiftKey`
 * from `onClick` for range selection (Radix calls `onCheckedChange` from the same click).
 */
export function Checkbox({ checked, className, ...props }: CheckboxProps) {
  return (
    <CheckboxPrimitive.Root
      checked={checked}
      className={cn(
        'inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-[4px] border border-line-input bg-surface text-primary-btn-fg transition-colors',
        'hover:border-fg-body focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50',
        'data-[state=checked]:border-primary-btn data-[state=checked]:bg-primary-btn data-[state=indeterminate]:border-primary-btn data-[state=indeterminate]:bg-primary-btn',
        className,
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator className="flex items-center justify-center">
        {checked === 'indeterminate' ? (
          <span aria-hidden="true" className="block h-0.5 w-2 rounded bg-current" />
        ) : (
          <Icon name="check" className="size-3" />
        )}
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}
