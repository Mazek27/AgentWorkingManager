import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { DigestBody } from './DigestBody';

export interface DigestModalProps {
  projectId: string;
  projectName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Project digest on demand: date range, Markdown preview, Copy and Download. */
export function DigestModal({ projectId, projectName, open, onOpenChange }: DigestModalProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Project digest" size="wide">
        {/* Mounted only while open: inputs reset on reopen and the preview is fetched only then. */}
        <DigestBody projectId={projectId} projectName={projectName} />
      </DialogContent>
    </Dialog>
  );
}
