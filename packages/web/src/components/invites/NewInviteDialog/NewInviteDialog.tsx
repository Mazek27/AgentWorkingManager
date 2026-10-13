import type { InviteResult } from '@awm/shared';
import { InviteForm, type InviteProject } from '@/components/invites/InviteForm';
import { Dialog, DialogContent } from '@/components/ui/Dialog';

export interface NewInviteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isAdmin: boolean;
  projects: InviteProject[];
  showEmail?: boolean;
  /** An invite was created; the dialog closes itself, the caller shows the one-time link. */
  onCreated: (result: InviteResult, email: string | null) => void;
}

/** "New invite link": Dialog around the unchanged `InviteForm` (the body mounts only while open, so each opening starts fresh). */
export function NewInviteDialog({ open, onOpenChange, onCreated, ...form }: NewInviteDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="New invite link" description="Create a single-use, expiring invite link.">
        <InviteForm
          {...form}
          onCreated={(result, email) => {
            onOpenChange(false);
            onCreated(result, email);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
