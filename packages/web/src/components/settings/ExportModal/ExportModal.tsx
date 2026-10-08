import { Modal } from '@/components/ui/Modal';
import { ExportBody } from './ExportBody';

/** Changelog export of the project's done tasks: date range, Markdown preview, Copy and Download. */
export function ExportModal({
  projectId,
  projectName,
  open,
  onClose,
}: {
  projectId: string;
  projectName: string;
  open: boolean;
  onClose: () => void;
}) {
  return (
    <Modal open={open} onClose={onClose} title="Export changelog" wide>
      {/* Mounted only while open: inputs reset on reopen and the preview is fetched only then. */}
      {open && <ExportBody projectId={projectId} projectName={projectName} />}
    </Modal>
  );
}
