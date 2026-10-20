import type { NoteVersion } from '@awm/shared';
import { useId, useState } from 'react';
import { useNoteVersions, useUpdateSubtask, useUpdateTask } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { MarkdownToggle } from '@/components/common/MarkdownToggle';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Tip } from '@/components/ui/Tooltip';
import { useConfirm } from '@/hooks/useConfirm';
import { useTick } from '@/hooks/useTick';
import { absoluteTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { NoteVersionItem } from './NoteVersionItem';

export interface NoteHistoryProps {
  taskId: string;
  projectId: string;
  subtaskId?: string;
  /** The notes as shown now (disables Restore of an identical version). */
  currentNotes: string | null;
  /** Controlled open state (no built-in toggle button). */
  open?: boolean;
}

/**
 * Previous versions of task notes (no `subtaskId`) or of one subtask's notes (CONTRACT "Notes history").
 * Collapsed by default; opening it fetches the list. Restore replaces the notes via the regular PATCH, which
 * saves the current text as a new version first, so a restore can itself be undone.
 *
 * Controlled form (task page): pass `open`; the toggle button is then the caller's ("History · N versions")
 * and only the list is rendered.
 */
export function NoteHistory({ taskId, projectId, subtaskId, currentNotes, open: controlledOpen }: NoteHistoryProps) {
  const [ownOpen, setOwnOpen] = useState(false);
  const controlled = controlledOpen !== undefined;
  const open = controlled ? controlledOpen : ownOpen;
  const restoring = useConfirm<NoteVersion>();
  const listId = useId();
  const now = useTick(30_000);
  const versions = useNoteVersions(taskId, subtaskId, open);
  const updateTask = useUpdateTask();
  const updateSubtask = useUpdateSubtask();
  const mutation = subtaskId ? updateSubtask : updateTask;

  const restore = () => {
    if (!restoring.target) return;
    const notes = restoring.target.body;
    const done = { onSuccess: restoring.close };
    if (subtaskId) updateSubtask.mutate({ id: subtaskId, taskId, projectId, patch: { notes } }, done);
    else updateTask.mutate({ id: taskId, projectId, patch: { notes } }, done);
  };

  const list = versions.data ?? [];
  if (controlled && !open) return null;
  return (
    <div>
      {!controlled && (
        <div className="flex items-center gap-2">
          <Tip content={open ? 'Hide earlier versions of the notes' : 'Show earlier versions of the notes'}>
            <Button variant="subtle" aria-expanded={open} aria-controls={listId} onClick={() => setOwnOpen((v) => !v)}>
              {open ? 'Hide history' : 'History'}
              {open && versions.data ? <span className="ml-1 opacity-60">{list.length}</span> : null}
            </Button>
          </Tip>
          {open && list.length > 0 && <MarkdownToggle />}
        </div>
      )}
      {open && (
        <Card id={listId} className={cn(!controlled && 'mt-2', 'p-3')}>
          {versions.isPending ? (
            <p className="text-xs text-muted">Loading...</p>
          ) : versions.error ? (
            <MutationError error={versions.error} size="xs" />
          ) : list.length === 0 ? (
            <p className="text-xs text-muted">No earlier versions.</p>
          ) : (
            <ul className="divide-y divide-divider">
              {list.map((v) => (
                <NoteVersionItem
                  key={v.id}
                  version={v}
                  now={now}
                  current={currentNotes}
                  restoring={mutation.isPending}
                  onRestore={restoring.ask}
                />
              ))}
            </ul>
          )}
        </Card>
      )}
      <ConfirmDialog
        {...restoring.dialogProps}
        title="Restore notes"
        confirmLabel="Restore"
        pendingLabel="Restoring..."
        danger={false}
        mutation={mutation}
        onConfirm={restore}
      >
        {`Replace the current ${subtaskId ? 'subtask ' : ''}notes with the version from ${
          restoring.target ? absoluteTime(restoring.target.createdAt) : ''
        }? The current text is kept in the history, so this can be undone.`}
      </ConfirmDialog>
    </div>
  );
}
