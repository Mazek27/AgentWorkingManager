import { Dialog as DialogPrimitive } from 'radix-ui';
import type { ComponentProps, ReactNode } from 'react';
import { useReturnFocus } from '@/components/ui/Dialog';
import { cn } from '@/lib/utils';

export const Sheet = DialogPrimitive.Root;
export const SheetTrigger = DialogPrimitive.Trigger;
export const SheetClose = DialogPrimitive.Close;

export interface SheetContentProps extends Omit<ComponentProps<typeof DialogPrimitive.Content>, 'title'> {
  /** Only `left` today (the mobile navigation). */
  side?: 'left';
  /** Accessible title (rendered visually hidden). */
  title: ReactNode;
}

/**
 * Side panel on the Dialog primitive (D-8): overlay `bg-black/40`, a 280px (max 85vw) panel on the left, under
 * the dialogs (`z-40`). Closes on Esc, on the overlay and through `SheetClose`.
 */
export function SheetContent({
  side = 'left',
  title,
  className,
  children,
  onCloseAutoFocus,
  ...props
}: SheetContentProps) {
  const focus = useReturnFocus({ onCloseAutoFocus });
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-black/40" />
      <DialogPrimitive.Content
        data-side={side}
        aria-describedby={undefined}
        className={cn(
          'fixed inset-y-0 left-0 z-40 w-[min(280px,85vw)] overflow-y-auto border-r border-line bg-surface shadow-xl focus:outline-none',
          className,
        )}
        {...props}
        {...focus.handlers}
      >
        {focus.remember}
        <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}
