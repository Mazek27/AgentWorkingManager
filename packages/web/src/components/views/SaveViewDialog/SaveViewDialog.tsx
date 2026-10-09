import type { SavedView, ViewQuery, ViewTab } from '@awm/shared';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { SaveViewForm } from './SaveViewForm';

export interface SaveViewDialogProps {
  projectId: string;
  tab: ViewTab;
  query: ViewQuery;
  /** A view to rename; null = save the current filters as a new one. */
  view: SavedView | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Dialog around `SaveViewForm` (the body mounts only while open, so each opening starts with a fresh form). */
export function SaveViewDialog({ open, onOpenChange, ...form }: SaveViewDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={form.view ? 'Rename view' : 'Save view'}>
        <SaveViewForm {...form} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}
