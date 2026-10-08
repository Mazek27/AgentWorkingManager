import { useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { effectiveGithubRepo } from '@awm/shared';
import type { Project, TaskDetail, TaskRef } from '@awm/shared';
import {
  useDeleteTask,
  useExportTaskToGithub,
  useGithubStatus,
  useMilestones,
  useProject,
  useRestoreTask,
  useTask,
  useTasks,
  useUnlinkExternalRef,
  useUpdateTask,
} from '../api/queries';
import { Breadcrumb, shortId } from '../components/Breadcrumb';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { DodChip } from '../components/DodChip';
import { EmptyState, Loading } from '../components/EmptyState';
import { InlineText } from '../components/InlineText';
import { MarkdownText, MarkdownToggle } from '../components/MarkdownText';
import { OrphanedPill } from '../components/OrphanedPill';
import { QuestionHistory } from '../components/QuestionHistory';
import { QuestionPrompt } from '../components/QuestionPrompt';
import { NeedsInputBadge } from '../components/TaskChips';
import { ActivityCard } from '../components/task/ActivityCard';
import { FilesTable } from '../components/task/FilesTable';
import { FooterActions } from '../components/task/FooterActions';
import { HandoffDodSection } from '../components/task/HandoffDodSection';
import { NotesSection } from '../components/task/NotesSection';
import { PropertyCard } from '../components/task/PropertyCard';
import { SubtaskList } from '../components/task/SubtaskList';
import { Chip } from '../components/ui/Chip';
import { useTick } from '../hooks/useTick';
import { timeAgo } from '../lib/format';
import { externalRefLabel, externalRefUrl, githubUnavailableReason } from '../lib/github';
import { deletedBannerText } from '../lib/trash';
import { btn, btnLink } from '../lib/ui';

/** Title (click to edit; blank reverts) and description (multiline, Ctrl+Enter; blank clears). */
function EditableHeader({ task, readOnly = false }: { task: TaskDetail; readOnly?: boolean }) {
  const update = useUpdateTask();
  const save = (patch: { title?: string; description?: string | null }) =>
    update.mutate({ id: task.id, projectId: task.projectId, patch });
  return (
    <>
      <InlineText
        as="h1"
        value={task.title}
        required
        maxLength={300}
        label="Task title"
        disabled={readOnly}
        className="text-[26px] font-bold leading-[1.2] tracking-[-0.01em]"
        inputClassName="text-[26px] font-bold leading-[1.2] tracking-[-0.01em]"
        onSave={(title) => title && save({ title })}
      />
      {update.error && <p className="text-sm text-red-text">{update.error.message}</p>}
      <InlineText
        value={task.description}
        multiline
        maxLength={10000}
        label="Task description"
        disabled={readOnly}
        placeholder="Add description (Markdown)"
        className="max-w-[760px] text-sm text-fg-body"
        onSave={(description) => save({ description })}
      >
        {task.description && <MarkdownText source={task.description} />}
      </InlineText>
      {task.description && <MarkdownToggle className="self-start" />}
    </>
  );
}

/** State chips under the title: needs input, orphaned, dependency state, DoD, archived, missing handoff. */
function TaskFlags({ task, now }: { task: TaskDetail; now: number }) {
  const openSubtasks = task.subtasks.filter((s) => s.status !== 'done').length;
  const done = task.status === 'done';
  const flags = [
    <OrphanedPill key="orphaned" task={task} />,
    <NeedsInputBadge key="needs-input" count={task.openQuestions} />,
    !task.isReady && !done ? (
      <Chip
        key="deps"
        tone={task.status === 'in_progress' ? 'amber' : 'neutral'}
        title="Agents cannot start this task until every task it is blocked by is done; you can."
      >
        {task.status === 'in_progress' ? 'started early' : 'waiting on dependencies'}
      </Chip>
    ) : null,
    done && openSubtasks > 0 ? (
      <Chip key="open-subtasks" tone="amber">
        done with open subtasks
      </Chip>
    ) : null,
    done ? <DodChip key="dod" check={task.dodCheck} /> : null,
    task.archivedAt ? (
      <Chip key="archived" title="Hidden from the task list and from agents; Unarchive (or reopening it) restores it">
        Archived {timeAgo(task.archivedAt, now)}
      </Chip>
    ) : null,
    done && !task.summary ? (
      <Chip key="no-handoff" tone="amber" title="The task was finished without a handoff summary (changed / files / remaining)">
        no handoff
      </Chip>
    ) : null,
  ].filter(Boolean);
  if (flags.length === 0) return null;
  return <div className="flex flex-wrap items-center gap-2">{flags}</div>;
}

/**
 * GitHub issue row of the property card: linked -> `owner/repo#123` (new tab) + Unlink; unlinked -> "Create GitHub
 * issue" (disabled with the reason as tooltip when the project has no repository or GitHub is unavailable).
 */
function GithubControls({ task, project }: { task: TaskDetail; project?: Project }) {
  const exportTask = useExportTaskToGithub();
  const unlink = useUnlinkExternalRef();
  const status = useGithubStatus(!task.externalRef);
  const [confirm, setConfirm] = useState<'export' | 'unlink' | null>(null);
  const repo = project ? effectiveGithubRepo(project) : null;
  const vars = { taskId: task.id, projectId: task.projectId };

  if (task.externalRef) {
    const url = externalRefUrl(task.externalRef);
    const text = externalRefLabel(task.externalRef);
    return (
      <span className="flex min-w-0 items-center gap-2">
        {url ? (
          <a href={url} target="_blank" rel="noopener noreferrer" className="truncate font-mono text-xs text-accent-text hover:underline">
            {text}
          </a>
        ) : (
          <span className="truncate font-mono text-xs">{text}</span>
        )}
        <button type="button" className={`${btnLink} text-xs text-muted`} disabled={unlink.isPending} onClick={() => setConfirm('unlink')}>
          Unlink
        </button>
        <ConfirmDialog
          open={confirm === 'unlink'}
          title="Unlink GitHub issue"
          confirmLabel="Unlink"
          pendingLabel="Unlinking..."
          danger={false}
          pending={unlink.isPending}
          error={unlink.error}
          onCancel={() => setConfirm(null)}
          onConfirm={() => unlink.mutate(vars, { onSuccess: () => setConfirm(null) })}
        >
          {`Remove the link to ${text}? The issue on GitHub is not changed; it can be imported or created again.`}
        </ConfirmDialog>
      </span>
    );
  }

  const reason = !repo ? 'Set the project’s GitHub repository first (Settings > GitHub)' : githubUnavailableReason(status.data);
  return (
    <span className="flex items-center gap-2">
      <button
        type="button"
        className={`${btnLink} text-xs`}
        disabled={!!reason || exportTask.isPending}
        title={reason ?? `Create an issue in ${repo} from this task and link it`}
        onClick={() => {
          exportTask.reset();
          setConfirm('export');
        }}
      >
        {exportTask.isPending ? 'Creating issue...' : 'Create GitHub issue'}
      </button>
      <ConfirmDialog
        open={confirm === 'export'}
        title="Create GitHub issue"
        confirmLabel="Create issue"
        pendingLabel="Creating..."
        danger={false}
        pending={exportTask.isPending}
        error={exportTask.error}
        onCancel={() => setConfirm(null)}
        onConfirm={() => exportTask.mutate(vars, { onSuccess: () => setConfirm(null) })}
      >
        {`Create an issue in ${repo ?? ''}? Title, description, subtasks and linked commits are copied; the task gets linked to it.`}
      </ConfirmDialog>
    </span>
  );
}

/** Open questions as purple cards, oldest first so they read in the order they were asked. */
function QuestionsSection({ task, focus }: { task: TaskDetail; focus: boolean }) {
  const open = task.questions.filter((q) => q.status === 'open').reverse();
  if (open.length === 0) return null;
  const subtaskTitle = (id: string | null) => (id ? task.subtasks.find((s) => s.id === id)?.title : undefined);
  return (
    <div className="flex flex-col gap-3">
      {open.map((q, i) => (
        <QuestionPrompt key={q.id} variant="card" question={q} subtaskTitle={subtaskTitle(q.subtaskId)} autoFocus={focus && i === 0} />
      ))}
    </div>
  );
}

function TaskBody({ task }: { task: TaskDetail }) {
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const update = useUpdateTask();
  const trash = useDeleteTask();
  const restore = useRestoreTask();
  const project = useProject(task.projectId);
  const milestones = useMilestones(task.projectId);
  const tasks = useTasks(task.projectId);
  const now = useTick();
  // A task in the trash is shown read-only: the fieldset below disables every control; Restore sits outside it.
  const readOnly = task.deletedAt !== null;
  const patch = (p: Parameters<typeof update.mutate>[0]['patch']) => update.mutate({ id: task.id, projectId: task.projectId, patch: p });
  const candidates: TaskRef[] = (tasks.data ?? [])
    .filter((t) => t.id !== task.id && !task.blockedBy.includes(t.id))
    .map((t) => ({ id: t.id, title: t.title, status: t.status }));
  const projectHref = `/projects/${task.projectId}`;

  return (
    <div className="flex flex-col gap-5">
      <Breadcrumb
        items={[
          { label: project.data?.name ?? 'Project', to: projectHref },
          { label: 'Board', to: projectHref },
          { label: shortId(task.id), mono: true, title: task.id },
        ]}
      />
      {task.deletedAt && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-board border border-amber-bar/50 bg-amber-chip px-4 py-3 text-sm text-amber-text"
        >
          <span>{deletedBannerText(task.deletedAt, now)}</span>
          <button
            type="button"
            className={btn}
            disabled={restore.isPending}
            onClick={() => restore.mutate({ id: task.id, projectId: task.projectId })}
          >
            {restore.isPending ? 'Restoring...' : 'Restore'}
          </button>
          {restore.error && <p className="w-full text-sm text-red-text">{restore.error.message}</p>}
        </div>
      )}
      <fieldset disabled={readOnly} className="flex min-w-0 flex-col gap-5">
        <header className="flex flex-col gap-2.5">
          <EditableHeader task={task} readOnly={readOnly} />
          <TaskFlags task={task} now={now} />
          {task.orphaned && task.assignedAgent && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-2 rounded-board border border-red-border bg-red-bg px-4 py-3 text-sm text-red-text"
            >
              <span>
                Orphaned: {task.assignedAgent.name} stopped responding{' '}
                {timeAgo(task.assignedAgent.staleAt ?? task.assignedAgent.lastSeenAt, now)}. Another agent can take it over.
              </span>
              <button type="button" className={btn} disabled={update.isPending} onClick={() => patch({ assignedAgentId: null })}>
                Unassign
              </button>
            </div>
          )}
        </header>

        <div className="flex flex-wrap items-start gap-7">
          <div className="flex min-w-0 flex-[3_1_520px] flex-col gap-6">
            <QuestionsSection task={task} focus={search.get('focus') === 'question'} />
            <SubtaskList task={task} project={project.data} readOnly={readOnly} />
            <FilesTable task={task} project={project.data} />
            <NotesSection task={task} readOnly={readOnly} />
            <HandoffDodSection task={task} project={project.data} />
            <QuestionHistory questions={task.questions.filter((q) => q.status !== 'open')} />
            {!readOnly && (
              <FooterActions
                task={task}
                archivePending={update.isPending}
                trashPending={trash.isPending}
                trashError={trash.error}
                onArchiveToggle={() => patch({ archived: !task.archivedAt })}
                onTrash={() =>
                  trash.mutate({ id: task.id, projectId: task.projectId }, { onSuccess: () => navigate(projectHref) })
                }
              />
            )}
          </div>

          <aside className="flex min-w-0 flex-[1_1_300px] flex-col gap-5">
            <PropertyCard
              task={task}
              now={now}
              pending={update.isPending}
              milestones={milestones.data ?? []}
              dependencyCandidates={candidates}
              onStatusChange={(status) => patch({ status })}
              onUnassign={() => patch({ assignedAgentId: null })}
              onAddDependency={(id) => patch({ blockedBy: [...task.blockedBy, id] })}
              onRemoveDependency={(id) => patch({ blockedBy: task.blockedBy.filter((x) => x !== id) })}
              onMilestoneChange={(milestoneId) => patch({ milestoneId })}
              github={<GithubControls task={task} project={project.data} />}
              error={update.error}
            />
            <ActivityCard activity={task.activity} />
          </aside>
        </div>
      </fieldset>
    </div>
  );
}

export function TaskPage() {
  const { taskId = '' } = useParams();
  const task = useTask(taskId);

  return (
    <div>
      {task.isPending && <Loading />}
      {task.error && (
        <EmptyState
          title={task.error.message.toLowerCase().includes('not found') ? 'Task not found' : 'Could not load task'}
          description={task.error.message}
        />
      )}
      {task.data && <TaskBody task={task.data} />}
    </div>
  );
}
