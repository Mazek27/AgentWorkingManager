import { openReviewSubtaskCount, type TaskRef, type TaskRelationKind } from '@awm/shared';
import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import {
  useCloneTask,
  useDeleteTask,
  useFields,
  useLabels,
  useLinkTasks,
  useMilestones,
  useProject,
  useSprints,
  useTaskIndex,
  useUnlinkTask,
  useUpdateTask,
} from '@/api/queries';
import type { TaskDetail as TaskDetailData } from '@/api/queries/taskDetail';
import { Breadcrumb } from '@/components/common/Breadcrumb';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { MutationError } from '@/components/common/MutationError';
import { QuestionHistory } from '@/components/questions/QuestionHistory';
import { ActivityCard } from '@/components/task/ActivityCard';
import { ChecksSection } from '@/components/task/ChecksSection';
import { ChildTasksSection } from '@/components/task/ChildTasksSection';
import { CommentsSection } from '@/components/task/CommentsSection';
import { CommitsPrsSection } from '@/components/task/CommitsPrsSection';
import { CriteriaSection } from '@/components/task/CriteriaSection';
import { DeletedTaskBanner } from '@/components/task/DeletedTaskBanner';
import { DocumentsCard } from '@/components/task/DocumentsCard';
import { FooterActions } from '@/components/task/FooterActions';
import { GateCheckSection } from '@/components/task/GateCheckSection';
import { HandoffDodSection } from '@/components/task/HandoffDodSection';
import { LinksSection } from '@/components/task/LinksSection';
import { NotesSection } from '@/components/task/NotesSection';
import { OrphanedTaskBanner } from '@/components/task/OrphanedTaskBanner';
import { ParkedLines } from '@/components/task/ParkedLines';
import { PausedAgentBanner } from '@/components/task/PausedAgentBanner';
import { PropertyCard } from '@/components/task/PropertyCard';
import { parentCandidates } from '@/components/task/PropertyCard/ParentValue';
import { ReservedPathsSection } from '@/components/task/ReservedPathsSection';
import { ReviewPanel } from '@/components/task/ReviewPanel';
import { SubtaskList } from '@/components/task/SubtaskList';
import { TaskDecisions } from '@/components/task/TaskDecisions';
import { TaskFlags } from '@/components/task/TaskFlags';
import { TaskGithubControls } from '@/components/task/TaskGithubControls';
import { TaskHeading } from '@/components/task/TaskHeading';
import { TaskNowSection } from '@/components/task/TaskNowSection';
import { TaskQuestions } from '@/components/task/TaskQuestions';
import { TraceWaterfall } from '@/components/task/TraceWaterfall';
import { WatchButton } from '@/components/task/WatchButton';
import { WorkerRunsCard } from '@/components/task/WorkerRunsCard';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import { useTick } from '@/hooks/useTick';
import { shortId, truncate } from '@/lib/format';
import { projectHref, taskPath } from '@/lib/nav/hrefs';

export function TaskDetail({ task }: { task: TaskDetailData }) {
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const update = useUpdateTask();
  const trash = useDeleteTask();
  const clone = useCloneTask();
  const link = useLinkTasks();
  const unlink = useUnlinkTask();
  const [dupTarget, setDupTarget] = useState<TaskRef | null>(null);
  const [closeAfter, setCloseAfter] = useState(true);
  const project = useProject(task.projectId);
  const milestones = useMilestones(task.projectId);
  const sprints = useSprints(task.projectId);
  const labels = useLabels(task.projectId);
  const fields = useFields(task.projectId);
  const tasks = useTaskIndex(task.projectId, false);
  const now = useTick();
  const [editing, setEditing] = useState(false);
  // A task in the trash is shown read-only: the fieldset below disables every control; Restore sits outside it.
  const readOnly = task.deletedAt !== null;
  const editingHeader = editing && !readOnly;
  const patch = (p: Parameters<typeof update.mutate>[0]['patch']) =>
    update.mutate({ id: task.id, projectId: task.projectId, patch: p });
  const candidates: TaskRef[] = (tasks.data?.tasks ?? [])
    .filter((t) => t.id !== task.id && !task.blockedBy.includes(t.id))
    .map((t) => ({ id: t.id, title: t.title, status: t.status }));
  const relatedIds = new Set((task.relations ?? []).map((r) => r.id));
  const relationCandidates = candidates.filter((t) => !relatedIds.has(t.id));
  const addRelation = (kind: TaskRelationKind, id: string) => {
    if (kind === 'relates') return link.mutate({ id: task.id, projectId: task.projectId, kind, targets: [id] });
    setCloseAfter(task.status !== 'done');
    setDupTarget(candidates.find((t) => t.id === id) ?? { id, title: id, status: 'todo' });
  };
  const parents = parentCandidates(task.id, task.parentId ?? null, tasks.data?.tasks ?? []);
  const boardHref = projectHref(task.projectId);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Breadcrumb
          items={[
            { label: project.data?.name ?? 'Project', to: boardHref },
            { label: 'Board', to: boardHref },
            ...(task.ancestors ?? []).map((a) => ({
              label: truncate(a.title, 24),
              to: taskPath(task.projectId, a.id),
              tip: a.title,
            })),
            { label: task.key ?? shortId(task.id), mono: true, tip: task.id },
          ]}
        />
        <div className="flex flex-wrap items-start gap-2">
          {!readOnly && <WatchButton taskId={task.id} />}
          {!readOnly && !editingHeader && (
            <>
              <Tip content="Create a todo copy of this task with its subtasks and acceptance criteria (no notes, links or assignee)">
                <Button
                  disabled={clone.isPending}
                  onClick={() =>
                    clone.mutate(
                      { id: task.id, projectId: task.projectId },
                      { onSuccess: (copy) => navigate(taskPath(copy.projectId, copy.id)) },
                    )
                  }
                >
                  <Icon name="copy" className="size-3.5" /> {clone.isPending ? 'Duplicating...' : 'Duplicate'}
                </Button>
              </Tip>
              <Tip content="Edit title and description">
                <Button onClick={() => setEditing(true)}>
                  <span aria-hidden="true">{'✎'}</span> Edit
                </Button>
              </Tip>
            </>
          )}
        </div>
      </div>
      <MutationError error={clone.error} prefix="Could not duplicate: " />
      <DeletedTaskBanner task={task} now={now} />
      <fieldset disabled={readOnly} className="flex min-w-0 flex-col gap-5">
        <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[minmax(0,3fr)_minmax(300px,1fr)]">
          <div className="flex min-w-0 flex-col gap-[18px]">
            <header className="flex flex-col gap-2.5">
              <TaskHeading task={task} editing={editingHeader} onClose={() => setEditing(false)} />
              <TaskFlags task={task} now={now} />
              <OrphanedTaskBanner
                task={task}
                now={now}
                pending={update.isPending}
                onUnassign={() => patch({ assignedAgentId: null })}
              />
              <PausedAgentBanner task={task} now={now} />
              <ParkedLines task={task} now={now} />
            </header>

            <TaskQuestions task={task} focus={search.get('focus') === 'question'} />
            <TaskNowSection agent={task.assignedAgent} projectId={task.projectId} />
            <SubtaskList task={task} project={project.data} readOnly={readOnly} />
            <TraceWaterfall taskId={task.id} />
            <LinksSection task={task} project={project.data} />
            <CommitsPrsSection task={task} project={project.data} />
            <NotesSection task={task} readOnly={readOnly} />
            {!readOnly && <ReviewPanel key={`${task.id}-${task.status}`} task={task} project={project.data} />}
            <CriteriaSection task={task} readOnly={readOnly} />
            <ChildTasksSection task={task} readOnly={readOnly} />
            <DocumentsCard task={task} readOnly={readOnly} now={now} />
            <CommentsSection task={task} readOnly={readOnly} />
            <TaskDecisions task={task} readOnly={readOnly} now={now} />
            <HandoffDodSection task={task} project={project.data} />
            <GateCheckSection
              check={task.gateCheck}
              project={project.data}
              latestCommitSha={task.commits?.at(-1)}
              openReviewCount={openReviewSubtaskCount(task.subtasks)}
            />
            <ChecksSection task={task} />
            <QuestionHistory questions={task.questions.filter((q) => q.status !== 'open')} />
            {!readOnly && (
              <FooterActions
                task={task}
                archivePending={update.isPending}
                trash={trash}
                onArchiveToggle={() => patch({ archived: !task.archivedAt })}
                onTrash={() =>
                  trash.mutate({ id: task.id, projectId: task.projectId }, { onSuccess: () => navigate(boardHref) })
                }
              />
            )}
          </div>

          <aside className="order-first flex min-w-0 flex-col gap-4 lg:order-none">
            <PropertyCard
              task={task}
              now={now}
              pending={update.isPending}
              milestones={milestones.data ?? []}
              sprints={sprints.data ?? []}
              onSprintChange={(sprintId) => patch({ sprintId })}
              dependencyCandidates={candidates}
              parentCandidates={parents}
              onParentChange={(parentId) => patch({ parentId })}
              reviewRequired={project.data?.reviewRequired ?? false}
              onStatusChange={(status) => patch({ status })}
              onPriorityChange={(priority) => patch({ priority })}
              onEstimateChange={(estimate) => patch({ estimate })}
              onDueDateChange={(dueDate) => patch({ dueDate })}
              onBudgetChange={(budgetUsd) => patch({ budgetUsd })}
              onOwnerActionChange={(ownerAction) => patch({ ownerAction })}
              onUnassign={() => patch({ assignedAgentId: null })}
              onAddDependency={(id) => patch({ blockedBy: [...task.blockedBy, id] })}
              onRemoveDependency={(id) => patch({ blockedBy: task.blockedBy.filter((x) => x !== id) })}
              relationCandidates={relationCandidates}
              onAddRelation={addRelation}
              onRemoveRelation={(otherId) => unlink.mutate({ id: task.id, otherId, projectId: task.projectId })}
              onMilestoneChange={(milestoneId) => patch({ milestoneId })}
              onAppTypeChange={(appTypeId) => patch({ appTypeId })}
              labels={labels.data ?? []}
              fields={fields.data ?? []}
              onFieldChange={(fieldId, value) => patch({ fieldValues: { [fieldId]: value } })}
              onLabelsChange={(labelIds) => patch({ labelIds })}
              github={<TaskGithubControls task={task} project={project.data} />}
              error={update.error ?? link.error ?? unlink.error}
            />
            <ReservedPathsSection taskId={task.id} now={now} />
            <WorkerRunsCard taskId={task.id} now={now} />
            <ActivityCard taskId={task.id} includeDeleted={task.deletedAt !== null} />
          </aside>
        </div>
      </fieldset>
      <ConfirmDialog
        open={dupTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDupTarget(null);
        }}
        title={dupTarget ? `Mark as duplicate of #${shortId(dupTarget.id)}` : 'Mark as duplicate'}
        confirmLabel="Mark duplicate"
        danger={false}
        mutation={link}
        onConfirm={() => {
          if (!dupTarget) return;
          link.mutate(
            { id: task.id, projectId: task.projectId, kind: 'duplicates', targets: [dupTarget.id], close: closeAfter },
            { onSuccess: () => setDupTarget(null) },
          );
        }}
      >
        <p>
          This task becomes a duplicate of &ldquo;{dupTarget?.title}&rdquo;. Both tasks link to each other; nothing is
          deleted.
        </p>
        {task.status !== 'done' && (
          <label className="mt-3 flex items-center gap-2">
            <Checkbox checked={closeAfter} onCheckedChange={(v) => setCloseAfter(v === true)} />
            Also close this task (mark done)
          </label>
        )}
      </ConfirmDialog>
    </div>
  );
}
