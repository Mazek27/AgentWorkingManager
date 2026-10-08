import type { Project } from '@awm/shared';
import { Modal } from '@/components/ui/Modal';
import { ImportBody } from './ImportBody';

/** Pick issues of the project's GitHub repository and import them as tasks (already imported ones are disabled). */
export function GithubImportModal({ project, open, onClose }: { project: Project; open: boolean; onClose: () => void }) {
  return (
    <Modal open={open} onClose={onClose} title="Import from GitHub" wide>
      {open && <ImportBody project={project} />}
    </Modal>
  );
}
