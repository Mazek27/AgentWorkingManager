import { Popover as PopoverPrimitive } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;
export const PopoverAnchor = PopoverPrimitive.Anchor;
export const PopoverClose = PopoverPrimitive.Close;

/** Floating panel class (Select / MultiSelect / Popover content): white box, hairline border, `shadow-md`. */
export const popoverPanelClass =
  'z-50 rounded-ctl border border-line bg-surface p-1 text-sm text-fg shadow-md outline-none';

/**
 * Portalled panel next to its trigger (`role="dialog"` with `data-state="open"`, so `useEscapeKey` stays quiet while
 * it is open). Closes on Esc and on a click outside; focus moves into it and back to the trigger.
 */
export function PopoverContent({
  className,
  align = 'start',
  sideOffset = 4,
  ...props
}: ComponentProps<typeof PopoverPrimitive.Content>) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        align={align}
        sideOffset={sideOffset}
        className={cn(popoverPanelClass, className)}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}
