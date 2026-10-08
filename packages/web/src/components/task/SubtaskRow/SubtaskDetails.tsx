import type { Project, Subtask } from '@awm/shared';
import { useAddLinks, useUpdateSubtask } from '@/api/queries';
import { MarkdownText } from '@/components/common/MarkdownText';
import { MarkdownToggle } from '@/components/common/MarkdownToggle';
import { LinkList } from '@/components/task/LinkList';
import { NoteHistory } from '@/components/task/NoteHistory';
import { NotesEditor } from '@/components/task/NotesEditor';

const without = (list: string[], value: string) => list.filter((x) => x !== value);

/** Notes and linked files/commits of a subtask (add via add-links, unlink via PATCH with the filtered list). */
export function SubtaskDetails({
  subtask,
  projectId,
  project,
  linkVariant = 'chips',
}: {
  subtask: Subtask;
  projectId: string;
  project?: Project;
  linkVariant?: 'chips' | 'table';
}) {
  const addLinks = useAddLinks();
  const update = useUpdateSubtask();
  return (
    <div className="mt-1 space-y-2 pl-7">
      {subtask.notes?.trim() && (
        <div className="rounded-ctl bg-bg p-2 text-xs text-fg-body">
          <div className="mb-1 flex justify-end">
            <MarkdownToggle />
          </div>
          <MarkdownText source={subtask.notes.trim()} />
        </div>
      )}
      <NotesEditor
        notes={subtask.notes}
        idPrefix={`sub-${subtask.id}`}
        pending={update.isPending}
        buttonClassName="rounded border border-line px-1.5 py-0.5 text-xs text-muted hover:bg-chip"
        onSave={(notes) =>
          update.mutateAsync({ id: subtask.id, taskId: subtask.taskId, projectId, patch: { notes } })
        }
      />
      <NoteHistory taskId={subtask.taskId} projectId={projectId} subtaskId={subtask.id} currentNotes={subtask.notes} className="" />
      <LinkList
        files={subtask.files}
        commits={subtask.commits}
        project={project}
        idPrefix={`sub-${subtask.id}`}
        removing={update.isPending}
        variant={linkVariant}
        onRemove={(kind, value) =>
          update.mutate({
            id: subtask.id,
            taskId: subtask.taskId,
            projectId,
            patch: kind === 'files' ? { files: without(subtask.files, value) } : { commits: without(subtask.commits, value) },
          })
        }
        onAdd={(links) => addLinks.mutateAsync({ taskId: subtask.taskId, projectId, subtaskId: subtask.id, ...links })}
      />
      {update.error && <p className="text-xs text-red-text">{update.error.message}</p>}
    </div>
  );
}
