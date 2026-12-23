import type { Project } from '@awm/shared';
import { useNavigate } from 'react-router';
import { useDecisions, useDeleteProject, useMe, useProjectCounts, useProjectNotes } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { Button } from '@/components/ui/Button';
import { useDisclosure } from '@/hooks/useDisclosure';

/** "Danger zone" at the bottom of the Settings tab: delete an empty project. Only for callers who can manage users. */
export function DangerSection({ project }: { project: Project }) {
  const me = useMe();
  return me.data?.canManageUsers ? <DeleteProject project={project} /> : null;
}

function DeleteProject({ project }: { project: Project }) {
  const counts = useProjectCounts(project.id);
  const notes = useProjectNotes(project.id);
  const decisions = useDecisions(project.id);
  const remove = useDeleteProject();
  const dialog = useDisclosure();
  const navigate = useNavigate();

  const loaded = counts.data && notes.data && decisions.data;
  // Archived tasks block, trashed ones do not. The server's 409 is the real guard.
  const blockers = loaded
    ? [
        Object.values(counts.data.byStatus).some((n) => n > 0) && 'tasks',
        counts.data.archived > 0 && 'archived tasks',
        notes.data.notes && 'project notes',
        decisions.data.length > 0 && 'decisions',
      ].filter(Boolean)
    : [];
  const loadError = counts.error ?? notes.error ?? decisions.error;

  return (
    <SectionCard id="danger" title="Danger zone">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-fg-body">
          {blockers.length > 0
            ? `Only an empty project can be deleted. This one still has: ${blockers.join(', ')}.`
            : 'Deletes this empty project and everything left in it, including its trash. This cannot be undone.'}
        </span>
        <Button variant="danger" disabled={!loaded || blockers.length > 0} onClick={dialog.onOpen}>
          Delete project
        </Button>
      </div>
      <MutationError error={loadError} prefix="Could not check whether the project is empty: " />
      <ConfirmDialog
        {...dialog.dialogProps}
        title="Delete project"
        confirmLabel="Delete project"
        pendingLabel="Deleting..."
        mutation={remove}
        onConfirm={() => remove.mutate(project.id, { onSuccess: () => void navigate('/') })}
      >
        Delete <strong className="break-words">{project.name}</strong>? Its trash, history and settings are removed with
        it. This cannot be undone.
      </ConfirmDialog>
    </SectionCard>
  );
}
