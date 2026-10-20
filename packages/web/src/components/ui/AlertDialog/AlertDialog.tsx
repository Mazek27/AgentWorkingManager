import { AlertDialog as AlertDialogPrimitive } from 'radix-ui';
import type { ComponentProps, ReactNode } from 'react';
import { closeButtonClass, dialogBoxClass, overlayClass, useReturnFocus } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';

export const AlertDialog = AlertDialogPrimitive.Root;
export const AlertDialogTrigger = AlertDialogPrimitive.Trigger;
/** Closes the alert dialog (and receives the initial focus: Radix focuses the last mounted Cancel). */
export const AlertDialogCancel = AlertDialogPrimitive.Cancel;
/** Closes on click: use a plain `Button` instead when the action may fail and the dialog must stay open. */
export const AlertDialogAction = AlertDialogPrimitive.Action;
export const AlertDialogDescription = AlertDialogPrimitive.Description;

export interface AlertDialogContentProps extends Omit<ComponentProps<typeof AlertDialogPrimitive.Content>, 'title'> {
  title: ReactNode;
  /** Accessible description; without one `aria-describedby` is cleared (no Radix warning). */
  description?: ReactNode;
}

/**
 * Confirmation box: the Dialog look (default width) with the same header and `x` (an `AlertDialogCancel`, so it
 * closes without an extra handler). Unlike Dialog it does **not** close on a click outside; Esc and Cancel do.
 * Put the footer's Cancel **after** the `x` in the tree (it is, below the body) so it gets the initial focus.
 */
export function AlertDialogContent({
  title,
  description,
  className,
  children,
  onCloseAutoFocus,
  ...props
}: AlertDialogContentProps) {
  const focus = useReturnFocus({ onCloseAutoFocus });
  return (
    <AlertDialogPrimitive.Portal>
      <AlertDialogPrimitive.Overlay className={overlayClass} />
      <AlertDialogPrimitive.Content
        className={dialogBoxClass('default', className)}
        {...(description === undefined ? { 'aria-describedby': undefined } : {})}
        {...props}
        {...focus.handlers}
      >
        {focus.remember}
        <div className="mb-4 flex items-center justify-between">
          <AlertDialogPrimitive.Title className="text-base font-semibold">{title}</AlertDialogPrimitive.Title>
          <AlertDialogPrimitive.Cancel aria-label="Close" className={closeButtonClass}>
            <Icon name="close" />
          </AlertDialogPrimitive.Cancel>
        </div>
        {description !== undefined && (
          <AlertDialogPrimitive.Description className="sr-only">{description}</AlertDialogPrimitive.Description>
        )}
        {children}
      </AlertDialogPrimitive.Content>
    </AlertDialogPrimitive.Portal>
  );
}
