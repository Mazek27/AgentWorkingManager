import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { ImportBody } from './ImportBody';

export interface ImportDialogProps {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Import tasks from an AWM JSON export, a Trello board JSON or a CSV file, with column mapping and a dry-run preview. */
export function ImportDialog({ projectId, open, onOpenChange }: ImportDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Import tasks" size="wide">
        {/* Mounted only while open: a reopened dialog starts at the file step. */}
        <ImportBody projectId={projectId} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}
