import { Dialog as DialogPrimitive } from 'radix-ui';
import type { ComponentProps, ReactNode } from 'react';
import { useReturnFocus } from '@/components/ui/Dialog';
import { cn } from '@/lib/utils';

export const Sheet = DialogPrimitive.Root;
export const SheetTrigger = DialogPrimitive.Trigger;
export const SheetClose = DialogPrimitive.Close;

export interface SheetContentProps extends Omit<ComponentProps<typeof DialogPrimitive.Content>, 'title'> {
  /** `left` (the mobile navigation) or `bottom` (a sheet of at most 85vh, full width). */
  side?: 'left' | 'bottom';
  /** Accessible title (rendered visually hidden). */
  title: ReactNode;
}

/**
 * Side panel on the Dialog primitive (D-8): overlay `bg-black/40`, a 280px (max 85vw) panel on the left (or, with `side="bottom"`, a full-width bottom sheet), under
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
          'fixed z-40 overflow-y-auto bg-surface shadow-xl focus:outline-none',
          side === 'bottom'
            ? 'inset-x-0 bottom-0 max-h-[85vh] rounded-t-board border-t border-line pb-[env(safe-area-inset-bottom)]'
            : 'inset-y-0 left-0 w-[min(280px,85vw)] border-r border-line',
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
