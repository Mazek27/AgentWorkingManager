import type { Project } from '@awm/shared';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { ImportBody } from './ImportBody';

export interface GithubImportModalProps {
  project: Project;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Pick issues of the project's GitHub repository and import them as tasks (already imported ones are disabled). */
export function GithubImportModal({ project, open, onOpenChange }: GithubImportModalProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* The body mounts only while open: the status is checked again and the filters reset on every open. */}
      <DialogContent title="Import from GitHub" size="wide">
        <ImportBody project={project} />
      </DialogContent>
    </Dialog>
  );
}
