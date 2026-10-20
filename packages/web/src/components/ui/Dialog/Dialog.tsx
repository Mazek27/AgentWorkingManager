import { Dialog as DialogPrimitive } from 'radix-ui';
import type { ComponentProps, ReactNode } from 'react';
import { Icon } from '@/components/ui/Icon';
import { cn } from '@/lib/utils';
import { useReturnFocus } from './useReturnFocus';

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;
export const DialogPortal = DialogPrimitive.Portal;
export const DialogDescription = DialogPrimitive.Description;

/** Backdrop of every modal (Dialog, AlertDialog): `bg-black/50`, as the native `<dialog>::backdrop` was. */
export const overlayClass = 'fixed inset-0 z-50 bg-black/50';

export type DialogSize = 'default' | 'wide';

/**
 * The dialog box (today's `Modal`): positioned like a native modal `<dialog>` (`inset-0 m-auto h-fit`, no
 * translate, so text stays on whole pixels), 32rem wide (`wide`: 48rem), scrolls when taller than the viewport.
 */
export function dialogBoxClass(size: DialogSize = 'default', className?: string): string {
  return cn(
    'fixed inset-0 z-50 m-auto h-fit max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-card border border-line bg-surface p-5 text-fg shadow-xl focus:outline-none',
    size === 'wide' ? 'w-[min(48rem,calc(100vw-2rem))]' : 'w-[min(32rem,calc(100vw-2rem))]',
    className,
  );
}

/** Title row of a dialog box: `h2` 16px / 600 and the close (x) icon button on the right. */
export function DialogHeader({ title, close }: { title: ReactNode; close?: ReactNode }) {
  return (
    <div className="mb-4 flex items-center justify-between">
      <DialogPrimitive.Title className="text-base font-semibold">{title}</DialogPrimitive.Title>
      {close}
    </div>
  );
}

/** The `x` button of the dialog header (`aria-label="Close"`). */
export const closeButtonClass = 'rounded-ctl p-1 text-muted hover:bg-chip';

export interface DialogContentProps extends Omit<ComponentProps<typeof DialogPrimitive.Content>, 'title'> {
  title: ReactNode;
  /** Accessible description; without one `aria-describedby` is cleared (no Radix warning). */
  description?: ReactNode;
  size?: DialogSize;
  /** Hide the `x` (the body has its own Cancel). */
  hideClose?: boolean;
}

/**
 * Portal + overlay + box + header. Closes on Esc, on a click outside and on the `x`; focus is trapped and
 * returns to the element that had it before opening (`useReturnFocus`). Body content goes in `children`.
 */
export function DialogContent({
  title,
  description,
  size = 'default',
  hideClose = false,
  className,
  children,
  onCloseAutoFocus,
  ...props
}: DialogContentProps) {
  const focus = useReturnFocus({ onCloseAutoFocus });
  return (
    <DialogPortal>
      <DialogPrimitive.Overlay className={overlayClass} />
      <DialogPrimitive.Content
        className={dialogBoxClass(size, className)}
        {...(description === undefined ? { 'aria-describedby': undefined } : {})}
        {...props}
        {...focus.handlers}
      >
        {focus.remember}
        <DialogHeader
          title={title}
          close={
            hideClose ? undefined : (
              <DialogPrimitive.Close aria-label="Close" className={closeButtonClass}>
                <Icon name="close" />
              </DialogPrimitive.Close>
            )
          }
        />
        {description !== undefined && (
          <DialogPrimitive.Description className="sr-only">{description}</DialogPrimitive.Description>
        )}
        {children}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
}
