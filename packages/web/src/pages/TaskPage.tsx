import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { STATUSES, dodSummary, effectiveGithubRepo } from '@awm/shared';
import type { Project, Status, Subtask, TaskDetail } from '@awm/shared';
import {
  useAddLinks,
  useAddNote,
  useAddSubtasks,
  useDeleteSubtask,
  useDeleteTask,
  useExportTaskToGithub,
  useGithubStatus,
  useMilestones,
  useMoveSubtask,
  useProject,
  useRestoreTask,
  useUnlinkExternalRef,
  useTask,
  useTasks,
  useUpdateSubtask,
  useUpdateTask,
} from '../api/queries';
import { ActivityTimeline } from '../components/ActivityTimeline';
import { AgentChip } from '../components/AgentChip';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { DependencyChips } from '../components/DependencyChips';
import { DodChip } from '../components/DodChip';
import { EmptyState, Loading } from '../components/EmptyState';
import { HandoffCard } from '../components/HandoffCard';
import { InlineText } from '../components/InlineText';
import { LinkList } from '../components/LinkList';
import { MarkdownText, MarkdownToggle } from '../components/MarkdownText';
import { NoteHistory } from '../components/NoteHistory';
import { NotesEditor } from '../components/NotesEditor';
import { ProgressBar } from '../components/ProgressBar';
import { OrphanedPill } from '../components/OrphanedPill';
import { QuestionHistory } from '../components/QuestionHistory';
import { QuestionPrompt } from '../components/QuestionPrompt';
import { StatusBadge } from '../components/StatusBadge';
import { SortableList } from '../components/SortableList';
import { SubtaskRow } from '../components/SubtaskRow';
import { NeedsInputBadge } from '../components/TaskCard';
import { deleteSubtaskText, deleteTaskText, deletedBannerText } from '../lib/trash';
import { useTick } from '../hooks/useTick';
import { splitLines, statusLabel, timeAgo } from '../lib/format';
import { externalRefLabel, externalRefUrl, githubUnavailableReason } from '../lib/github';
import { btn, btnDanger, btnPrimary, card, input, label, mutedText } from '../lib/ui';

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
        className="text-xl font-semibold"
        inputClassName="text-xl font-semibold"
        onSave={(title) => title && save({ title })}
      />
      {update.error && <p className="mt-1 text-sm text-red-600 dark:text-red-400">{update.error.message}</p>}
      <InlineText
        value={task.description}
        multiline
        maxLength={10000}
        label="Task description"
        disabled={readOnly}
        placeholder="Add description (Markdown)"
        className="mt-2 text-sm text-slate-700 dark:text-zinc-300"
        onSave={(description) => save({ description })}
      >
        {task.description && <MarkdownText source={task.description} />}
      </InlineText>
      {task.description && <MarkdownToggle className="mt-1" />}
    </>
  );
}

function AddSubtasksForm({ task }: { task: TaskDetail }) {
  const add = useAddSubtasks();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const titles = splitLines(text);
    if (titles.length === 0) return;
    add.mutate(
      { taskId: task.id, projectId: task.projectId, titles },
      {
        onSuccess: () => {
          setText('');
          setOpen(false);
        },
      },
    );
  };

  if (!open) {
    return (
      <button type="button" className={btn} onClick={() => setOpen(true)}>
        Add subtasks
      </button>
    );
  }
  return (
    <form onSubmit={submit} className="space-y-2">
      <label className={label} htmlFor="add-sub">
        One subtask per line
      </label>
      <textarea
        id="add-sub"
        className={input}
        rows={4}
        value={text}
        autoFocus
        onChange={(e) => setText(e.target.value)}
      />
      {add.error && <p className="text-sm text-red-600 dark:text-red-400">{add.error.message}</p>}
      <div className="flex gap-2">
        <button type="submit" className={btnPrimary} disabled={add.isPending || splitLines(text).length === 0}>
          {add.isPending ? 'Adding...' : 'Add'}
        </button>
        <button type="button" className={btn} onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function AddNoteForm({ task }: { task: TaskDetail }) {
  const add = useAddNote();
  const [text, setText] = useState('');

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (!t) return;
    add.mutate({ taskId: task.id, projectId: task.projectId, text: t }, { onSuccess: () => setText('') });
  };

  return (
    <form onSubmit={submit} className="mt-3 space-y-2">
      <label className={label} htmlFor="add-note">
        Add note
      </label>
      <textarea
        id="add-note"
        className={input}
        rows={3}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      {add.error && <p className="text-sm text-red-600 dark:text-red-400">{add.error.message}</p>}
      <button type="submit" className={btnPrimary} disabled={add.isPending || !text.trim()}>
        {add.isPending ? 'Saving...' : 'Add note'}
      </button>
    </form>
  );
}

/** "Blocked by" (editable) and "Blocks" (read-only) lists; the UI may also start a task that is not ready. */
function DependenciesSection({ task }: { task: TaskDetail }) {
  const update = useUpdateTask();
  const tasks = useTasks(task.projectId);
  const candidates = (tasks.data ?? []).filter((t) => t.id !== task.id && !task.blockedBy.includes(t.id));
  const setDeps = (blockedBy: string[]) => update.mutate({ id: task.id, projectId: task.projectId, patch: { blockedBy } });

  return (
    <section aria-labelledby="deps-heading">
      <h2 id="deps-heading" className="mb-2 text-sm font-semibold">
        Dependencies
      </h2>
      <div className="space-y-2 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-slate-600 dark:text-zinc-400">Blocked by</span>
          {task.blockedByTasks.length === 0 ? (
            <span className="text-slate-500 dark:text-zinc-400">nothing</span>
          ) : (
            <DependencyChips
              tasks={task.blockedByTasks}
              projectId={task.projectId}
              disabled={update.isPending}
              onRemove={(id) => setDeps(task.blockedBy.filter((x) => x !== id))}
            />
          )}
          {candidates.length > 0 && (
            <select
              aria-label="Add dependency"
              className={`${input} w-auto max-w-[16rem]`}
              value=""
              disabled={update.isPending}
              onChange={(e) => {
                if (e.target.value) setDeps([...task.blockedBy, e.target.value]);
              }}
            >
              <option value="">Add dependency...</option>
              {candidates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title} ({statusLabel(t.status)})
                </option>
              ))}
            </select>
          )}
        </div>
        {task.blocks.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-slate-600 dark:text-zinc-400">Blocks</span>
            <DependencyChips tasks={task.blocks} projectId={task.projectId} />
          </div>
        )}
        {update.error && <p className="text-sm text-red-600 dark:text-red-400">{update.error.message}</p>}
      </div>
    </section>
  );
}

/** Files and commits linked to the task itself (subtasks show theirs in their row details). */
function LinksSection({ task, project }: { task: TaskDetail; project?: Project }) {
  const addLinks = useAddLinks();
  const update = useUpdateTask();
  const without = (list: string[], value: string) => list.filter((x) => x !== value);
  return (
    <section aria-labelledby="links-heading">
      <h2 id="links-heading" className="mb-2 text-sm font-semibold">
        Files &amp; commits
      </h2>
      <LinkList
        files={task.files}
        commits={task.commits}
        project={project}
        idPrefix="task-links"
        removing={update.isPending}
        onRemove={(kind, value) =>
          update.mutate({
            id: task.id,
            projectId: task.projectId,
            patch: kind === 'files' ? { files: without(task.files, value) } : { commits: without(task.commits, value) },
          })
        }
        onAdd={(links) => addLinks.mutateAsync({ taskId: task.id, projectId: task.projectId, ...links })}
      />
      {update.error && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{update.error.message}</p>}
    </section>
  );
}

/**
 * The task's handoff summary. Done tasks without one show "No handoff written."; on a task that is not done
 * (reopened, or a mid-task handoff) the section is titled "Previous handoff".
 */
function HandoffSection({ task }: { task: TaskDetail }) {
  if (!task.summary && task.status !== 'done') return null;
  return (
    <section aria-labelledby="handoff-heading">
      <h2 id="handoff-heading" className="mb-2 text-sm font-semibold">
        {task.status === 'done' ? 'Handoff' : 'Previous handoff'}
      </h2>
      {task.summary ? (
        <HandoffCard summary={task.summary} />
      ) : (
        <p className="text-sm text-slate-500 dark:text-zinc-400">No handoff written.</p>
      )}
    </section>
  );
}

/**
 * Definition of done of the task. Done with a recorded check: the snapshot as checkboxes (toggling one PATCHes
 * the full confirmed set). Done without a check while the project has a DoD: the current items as checkboxes
 * (the first toggle records the check). Not done: the project's DoD read-only. Nothing when there is no DoD.
 */
function DodSection({ task, project }: { task: TaskDetail; project?: Project }) {
  const update = useUpdateTask();
  const projectItems = project?.definitionOfDone ?? [];
  const check = task.dodCheck;
  if (!check && projectItems.length === 0) return null;
  const done = task.status === 'done';
  const s = dodSummary(check);
  const incomplete = !!s && s.missing.length > 0;
  const confirmedIds = check ? check.items.filter((i) => i.confirmed).map((i) => i.id) : [];
  const rows = done && check ? check.items : projectItems.map((i) => ({ ...i, confirmed: false }));
  const toggle = (id: string, on: boolean) =>
    update.mutate({
      id: task.id,
      projectId: task.projectId,
      patch: { dodConfirmed: on ? [...confirmedIds, id] : confirmedIds.filter((x) => x !== id) },
    });

  return (
    <section aria-labelledby="dod-heading">
      <h2
        id="dod-heading"
        className={`mb-2 text-sm font-semibold ${incomplete ? 'text-amber-800 dark:text-amber-200' : ''}`}
      >
        Definition of done{s ? ` ${s.confirmed}/${s.total}` : ''}
      </h2>
      {done && !check && <p className={`${mutedText} mb-2 text-sm`}>No DoD check recorded. Tick the items that were verified.</p>}
      {!done && <p className={`${mutedText} mb-2 text-sm`}>Confirmed when the task is marked done.</p>}
      <ul className={`${card} divide-y divide-slate-200 dark:divide-zinc-800`}>
        {rows.map((item) => (
          <li key={item.id} className="px-3 py-1.5 text-sm">
            {done ? (
              <label className="flex cursor-pointer items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={item.confirmed}
                  disabled={update.isPending}
                  onChange={(e) => toggle(item.id, e.target.checked)}
                />
                <span className={`break-words ${item.confirmed ? '' : 'text-amber-800 dark:text-amber-200'}`}>{item.text}</span>
              </label>
            ) : (
              <span className="break-words text-slate-600 dark:text-zinc-300">{item.text}</span>
            )}
          </li>
        ))}
      </ul>
      {update.error && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{update.error.message}</p>}
    </section>
  );
}

/**
 * GitHub link of the task: linked -> `owner/repo#123` (new tab) + Unlink; unlinked -> "Create GitHub issue"
 * (disabled with the reason as tooltip when the project has no repository or GitHub is unavailable).
 */
function GithubControls({ task, project }: { task: TaskDetail; project?: Project }) {
  const exportTask = useExportTaskToGithub();
  const unlink = useUnlinkExternalRef();
  const status = useGithubStatus(!task.externalRef);
  const [confirm, setConfirm] = useState<'export' | 'unlink' | null>(null);
  const repo = project ? effectiveGithubRepo(project) : null;
  const vars = { taskId: task.id, projectId: task.projectId };
  const linkBtn =
    'text-xs text-slate-500 underline-offset-2 hover:text-slate-800 hover:underline disabled:cursor-not-allowed disabled:opacity-50 dark:text-zinc-400 dark:hover:text-zinc-100';

  if (task.externalRef) {
    const url = externalRefUrl(task.externalRef);
    const text = externalRefLabel(task.externalRef);
    return (
      <span className="inline-flex items-center gap-2 text-sm">
        {url ? (
          <a href={url} target="_blank" rel="noopener noreferrer" className="font-mono text-blue-700 hover:underline dark:text-blue-400">
            {text}
          </a>
        ) : (
          <span className="font-mono">{text}</span>
        )}
        <button type="button" className={linkBtn} disabled={unlink.isPending} onClick={() => setConfirm('unlink')}>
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

  const reason = !repo ? 'Set the project’s GitHub repository first (Import from GitHub on the project page)' : githubUnavailableReason(status.data);
  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        className={linkBtn}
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

/** Open questions (answer boxes), oldest first so they read in the order they were asked. */
function QuestionsSection({ task, focus }: { task: TaskDetail; focus: boolean }) {
  const open = task.questions.filter((q) => q.status === 'open').reverse();
  if (open.length === 0) return null;
  const subtaskTitle = (id: string | null) => (id ? task.subtasks.find((s) => s.id === id)?.title : undefined);
  return (
    <section aria-labelledby="questions-heading">
      <h2 id="questions-heading" className="mb-2 text-sm font-semibold text-violet-800 dark:text-violet-200">
        Questions waiting for you
      </h2>
      <div className="space-y-2">
        {open.map((q, i) => (
          <QuestionPrompt key={q.id} question={q} subtaskTitle={subtaskTitle(q.subtaskId)} autoFocus={focus && i === 0} />
        ))}
      </div>
    </section>
  );
}

/** Milestone of the task (CONTRACT "Milestones"): a select over the project's milestones; shown only when there are any. */
function MilestoneSelect({ task, disabled }: { task: TaskDetail; disabled: boolean }) {
  const milestones = useMilestones(task.projectId);
  const update = useUpdateTask();
  const list = milestones.data ?? [];
  if (list.length === 0 && !task.milestoneId) return null;
  const known = list.some((m) => m.id === task.milestoneId);
  return (
    <label className="inline-flex items-center gap-1 text-xs text-slate-500 dark:text-zinc-400">
      Milestone
      <select
        aria-label="Milestone"
        className={`${input} w-auto`}
        value={task.milestoneId ?? ''}
        disabled={disabled || update.isPending}
        onChange={(e) =>
          update.mutate({ id: task.id, projectId: task.projectId, patch: { milestoneId: e.target.value || null } })
        }
      >
        <option value="">None</option>
        {list.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
        {task.milestoneId && !known && <option value={task.milestoneId}>Unknown milestone</option>}
      </select>
      {update.error && <span className="text-red-600 dark:text-red-400">{update.error.message}</span>}
    </label>
  );
}

function TaskBody({ task }: { task: TaskDetail }) {
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const update = useUpdateTask();
  const del = useDeleteTask();
  const updateSub = useUpdateSubtask();
  const delSub = useDeleteSubtask();
  const moveSub = useMoveSubtask();
  const updateNotes = useUpdateTask();
  const project = useProject(task.projectId);
  const now = useTick();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deletingSub, setDeletingSub] = useState<Subtask | null>(null);
  const restore = useRestoreTask();
  // A task in the trash is shown read-only: the fieldset below disables every control; Restore sits outside it.
  const readOnly = task.deletedAt !== null;

  const openSubtasks = task.subtasks.filter((s) => s.status !== 'done').length;
  const doneWithOpen = task.status === 'done' && openSubtasks > 0;

  const onDelete = () =>
    del.mutate(
      { id: task.id, projectId: task.projectId },
      { onSuccess: () => navigate(`/projects/${task.projectId}`) },
    );

  return (
    <div className="grid gap-6 md:grid-cols-[minmax(0,1fr)_20rem]">
      <div className="space-y-6">
        {task.deletedAt && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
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
            {restore.error && <p className="w-full text-sm text-red-600 dark:text-red-400">{restore.error.message}</p>}
          </div>
        )}
        <fieldset disabled={readOnly} className="min-w-0 space-y-6">
          <section>
            <EditableHeader task={task} readOnly={readOnly} />
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <StatusBadge status={task.status} />
              <OrphanedPill task={task} />
              <NeedsInputBadge count={task.openQuestions} />
              <select
                aria-label="Change status"
                className={`${input} w-auto`}
                value={task.status}
                onChange={(e) =>
                  update.mutate({
                    id: task.id,
                    projectId: task.projectId,
                    patch: { status: e.target.value as Status },
                  })
                }
              >
                {STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {statusLabel(s)}
                  </option>
                ))}
              </select>
              {!task.isReady && task.status !== 'done' && (
                <span
                  className={`rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${
                    task.status === 'in_progress'
                      ? 'bg-amber-100 text-amber-800 ring-amber-300 dark:bg-amber-950 dark:text-amber-200 dark:ring-amber-800'
                      : 'bg-slate-100 text-slate-700 ring-slate-300 dark:bg-zinc-800 dark:text-zinc-300 dark:ring-zinc-700'
                  }`}
                  title="Agents cannot start this task until every task it is blocked by is done; you can."
                >
                  {task.status === 'in_progress' ? 'started early' : 'waiting on dependencies'}
                </span>
              )}
              {doneWithOpen && (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 ring-1 ring-inset ring-amber-300 dark:bg-amber-950 dark:text-amber-200 dark:ring-amber-800">
                  done with open subtasks
                </span>
              )}
              {task.status === 'done' && <DodChip check={task.dodCheck} />}
              {task.archivedAt && (
                <span
                  className="rounded-full bg-slate-200 px-2 py-0.5 text-xs font-medium text-slate-600 dark:bg-zinc-800 dark:text-zinc-400"
                  title="Hidden from the task list and from agents; Unarchive (or reopening it) restores it"
                >
                  Archived {timeAgo(task.archivedAt, now)}
                </span>
              )}
              {task.status === 'done' && !task.summary && (
                <span
                  className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 ring-1 ring-inset ring-amber-300 dark:bg-amber-950 dark:text-amber-200 dark:ring-amber-800"
                  title="The task was finished without a handoff summary (changed / files / remaining)"
                >
                  no handoff
                </span>
              )}
              <MilestoneSelect task={task} disabled={update.isPending} />
              <span className="inline-flex items-center gap-2 text-sm text-slate-500 dark:text-zinc-400">
                {task.assignedAgent ? <AgentChip agent={task.assignedAgent} /> : 'Unassigned'}
                {task.assignedAgentId && (
                  <button
                    type="button"
                    className="text-xs text-slate-500 underline-offset-2 hover:text-slate-800 hover:underline disabled:opacity-50 dark:text-zinc-400 dark:hover:text-zinc-100"
                    disabled={update.isPending}
                    title="Remove the assignee (status is kept); any agent can then claim the task"
                    onClick={() =>
                      update.mutate({ id: task.id, projectId: task.projectId, patch: { assignedAgentId: null } })
                    }
                  >
                    Unassign
                  </button>
                )}
              </span>
              <GithubControls task={task} project={project.data} />
            </div>
            {task.orphaned && task.assignedAgent && (
              <div
                role="status"
                className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200"
              >
                <span>
                  Orphaned: {task.assignedAgent.name} stopped responding{' '}
                  {timeAgo(task.assignedAgent.staleAt ?? task.assignedAgent.lastSeenAt, now)}. Another agent can take it over.
                </span>
                <button
                  type="button"
                  className={btn}
                  disabled={update.isPending}
                  onClick={() =>
                    update.mutate({ id: task.id, projectId: task.projectId, patch: { assignedAgentId: null } })
                  }
                >
                  Unassign
                </button>
              </div>
            )}
            {update.error && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{update.error.message}</p>}
          </section>

          <QuestionsSection task={task} focus={search.get('focus') === 'question'} />

          <DependenciesSection task={task} />

          <section>
            <div className="mb-2 flex items-center justify-between gap-4">
              <h2 className="text-sm font-semibold">Subtasks</h2>
              {task.subtaskCounts.total > 0 && (
                <div className="w-40">
                  <ProgressBar done={task.subtaskCounts.done} total={task.subtaskCounts.total} />
                </div>
              )}
            </div>
            {task.subtasks.length === 0 ? (
              <p className="mb-3 text-sm text-slate-500 dark:text-zinc-400">No subtasks.</p>
            ) : (
              <SortableList
                items={task.subtasks}
                label="Subtask"
                disabled={readOnly}
                as="ul"
                itemAs="li"
                className={`${card} mb-3 divide-y divide-slate-200 dark:divide-zinc-800`}
                onMove={(id, beforeId) => moveSub.mutate({ id, beforeId, taskId: task.id, projectId: task.projectId })}
              >
                {(s) => (
                  <SubtaskRow
                    subtask={s}
                    projectId={task.projectId}
                    project={project.data}
                    onStatusChange={(status) =>
                      updateSub.mutate({
                        id: s.id,
                        taskId: task.id,
                        projectId: task.projectId,
                        patch: { status },
                      })
                    }
                    onRename={(title) =>
                      updateSub.mutate({ id: s.id, taskId: task.id, projectId: task.projectId, patch: { title } })
                    }
                    onDelete={() => {
                      delSub.reset();
                      setDeletingSub(s);
                    }}
                    readOnly={readOnly}
                  />
                )}
              </SortableList>
            )}
            {updateSub.error && <p className="mb-2 text-sm text-red-600 dark:text-red-400">{updateSub.error.message}</p>}
            {moveSub.error && <p className="mb-2 text-sm text-red-600 dark:text-red-400">Could not reorder: {moveSub.error.message}</p>}
            <AddSubtasksForm task={task} />
          </section>

          <LinksSection task={task} project={project.data} />

          <HandoffSection task={task} />

          <DodSection task={task} project={project.data} />

          <section>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold">Notes</h2>
              {task.notes?.trim() && <MarkdownToggle />}
            </div>
            {task.notes?.trim() ? (
              <div className={`${card} p-3 text-sm`}>
                <MarkdownText source={task.notes.trim()} />
              </div>
            ) : (
              <p className="text-sm text-slate-500 dark:text-zinc-400">No notes yet.</p>
            )}
            <div className="mt-2">
              <NotesEditor
                notes={task.notes}
                idPrefix="task"
                pending={updateNotes.isPending}
                error={updateNotes.error}
                onSave={(notes) => updateNotes.mutateAsync({ id: task.id, projectId: task.projectId, patch: { notes } })}
              />
            </div>
            <NoteHistory taskId={task.id} projectId={task.projectId} currentNotes={task.notes} />
            <AddNoteForm task={task} />
          </section>

          <QuestionHistory questions={task.questions.filter((q) => q.status !== 'open')} />

          {!readOnly && (
            <section>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={btn}
                  disabled={update.isPending || (!task.archivedAt && task.status !== 'done')}
                  title={
                    task.archivedAt
                      ? 'Show the task in the list again'
                      : task.status === 'done'
                        ? 'Hide the task from the list and from agents (reversible)'
                        : 'Only done tasks can be archived'
                  }
                  onClick={() =>
                    update.mutate({ id: task.id, projectId: task.projectId, patch: { archived: !task.archivedAt } })
                  }
                >
                  {task.archivedAt ? 'Unarchive' : 'Archive'}
                </button>
                <button
                  type="button"
                  className={btnDanger}
                  onClick={() => {
                    del.reset();
                    setConfirmDelete(true);
                  }}
                  disabled={del.isPending}
                  title="Hidden from the board and from agents; restore it from the project's Trash"
                >
                  {del.isPending ? 'Moving...' : 'Move to trash'}
                </button>
              </div>
              <ConfirmDialog
                open={confirmDelete}
                title="Move task to the trash"
                confirmLabel="Move to trash"
                pendingLabel="Moving..."
                pending={del.isPending}
                error={del.error}
                onCancel={() => setConfirmDelete(false)}
                onConfirm={onDelete}
              >
                {deleteTaskText(task.title, task.subtaskCounts)}
              </ConfirmDialog>
              <ConfirmDialog
                open={deletingSub !== null}
                title="Move subtask to the trash"
                confirmLabel="Move to trash"
                pendingLabel="Moving..."
                pending={delSub.isPending}
                error={delSub.error}
                onCancel={() => setDeletingSub(null)}
                onConfirm={() => {
                  if (!deletingSub) return;
                  delSub.mutate(
                    { id: deletingSub.id, taskId: task.id, projectId: task.projectId },
                    { onSuccess: () => setDeletingSub(null) },
                  );
                }}
              >
                {deleteSubtaskText(deletingSub?.title ?? '')}
              </ConfirmDialog>
            </section>
          )}
        </fieldset>
      </div>


      <aside>
        <h2 className="mb-3 text-sm font-semibold">Activity</h2>
        <div className={`${card} p-3`}>
          <ActivityTimeline activity={task.activity} />
        </div>
      </aside>
    </div>
  );
}

export function TaskPage() {
  const { projectId = '', taskId = '' } = useParams();
  const task = useTask(taskId);

  return (
    <div>
      <p className="mb-3 text-sm">
        <Link
          to={`/projects/${projectId}`}
          className="text-slate-500 hover:underline dark:text-zinc-400"
        >
          &larr; Back to project
        </Link>
      </p>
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
