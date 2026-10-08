import type { ReactNode } from 'react';
import { Dialog, DialogContent } from '@/components/ui/Dialog';

/**
 * @deprecated Transitional shim (D-5): the old `Modal` props on the Radix `Dialog`. Use `Dialog` + `DialogContent`
 * (with `useDisclosure`) instead; WCR-11 deletes this file.
 */
export function Modal({
  open,
  onClose,
  title,
  wide = false,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  /** 48rem instead of 32rem (previews). */
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent title={title} size={wide ? 'wide' : 'default'}>
        {children}
      </DialogContent>
    </Dialog>
  );
}
