import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { ExportBody } from './ExportBody';

export interface ExportModalProps {
  projectId: string;
  projectName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Changelog export of the project's done tasks: date range, Markdown preview, Copy and Download. */
export function ExportModal({ projectId, projectName, open, onOpenChange }: ExportModalProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Export changelog" size="wide">
        {/* Mounted only while open: inputs reset on reopen and the preview is fetched only then. */}
        <ExportBody projectId={projectId} projectName={projectName} />
      </DialogContent>
    </Dialog>
  );
}
