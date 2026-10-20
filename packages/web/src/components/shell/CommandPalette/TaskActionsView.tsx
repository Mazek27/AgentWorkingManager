import type { UpdateTaskInput } from '@awm/shared';
import { useQueryClient } from '@tanstack/react-query';
import { type Ref, useImperativeHandle, useLayoutEffect } from 'react';
import { useNavigate } from 'react-router';
import { keys } from '@/api/keys';
import { useLabels, useMilestones, useProject, useTask, useUpdateTask } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { selectedRowClass } from '@/components/ui/Card';
import { Icon } from '@/components/ui/Icon';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import { useScrollIntoViewWhen } from '@/hooks/useScrollIntoViewWhen';
import { taskPath } from '@/lib/nav/hrefs';
import { filterActions, type TaskAction, taskActions, toggleLabel } from '@/lib/nav/search';
import { cn } from '@/lib/utils';
import { optionId } from './PaletteResults';

/** The task the actions view acts on. */
export interface PaletteTask {
  taskId: string;
  projectId: string;
  title: string;
}

/** What the palette input drives: Enter runs the active action. */
export interface TaskActionsHandle {
  run(): void;
}

/** What the palette renders from the actions step: `count` clamps the cursor, `activeKey` is the input's `aria-activedescendant`. */
export interface TaskActionsState {
  count: number;
  activeKey: string | null;
}

/** An action is "set" when it describes the task's current state (shown with a check). */
const isSet = (a: TaskAction) =>
  a.kind === 'status' || a.kind === 'milestone' ? a.current : a.kind === 'label' ? a.on : false;

function ActionRow({
  action,
  active,
  onPick,
  onHover,
}: {
  action: TaskAction;
  active: boolean;
  onPick(): void;
  onHover(): void;
}) {
  const ref = useScrollIntoViewWhen<HTMLDivElement>(active);
  return (
    <div
      ref={ref}
      id={optionId(`action:${action.key}`)}
      role="option"
      aria-selected={active}
      aria-checked={action.kind === 'label' ? action.on : undefined}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPick}
      onMouseMove={onHover}
      className={cn(
        'flex cursor-pointer items-center gap-2 rounded-ctl px-2.5 py-1.5 text-sm',
        active && cn('bg-bg', selectedRowClass),
      )}
    >
      <span className="w-4 shrink-0 text-green-text">
        {isSet(action) && <Icon name="check" className="size-3.5" />}
      </span>
      <span className="min-w-0 flex-1 truncate">{action.label}</span>
    </div>
  );
}

export interface TaskActionsViewProps {
  target: PaletteTask;
  /** The palette input: filters the actions. */
  q: string;
  cursor: number;
  onHover(index: number): void;
  /** Closes the palette (after "Open task"). */
  onDone(): void;
  handleRef: Ref<TaskActionsHandle>;
  /**
   * Gets the action count and the active option after every change, before paint, so the palette re-renders with
   * them (read from the handle during the palette's own render, they lagged one render behind the cursor).
   */
  onState(state: TaskActionsState): void;
}

/**
 * The palette's second step for one task: open it, copy its id, set its status or milestone, toggle a label.
 * Status / milestone / label changes go through `PATCH /api/tasks/:id` as the human and stay in this view, so
 * several labels can be toggled in a row; the check marks follow the refetched task.
 */
export function TaskActionsView({ target, q, cursor, onHover, onDone, handleRef, onState }: TaskActionsViewProps) {
  const task = useTask(target.taskId);
  const project = useProject(target.projectId);
  const milestones = useMilestones(target.projectId);
  const labels = useLabels(target.projectId);
  const update = useUpdateTask();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { copied, copy } = useCopyFeedback();

  const actions = task.data
    ? filterActions(
        taskActions({
          task: task.data,
          milestones: milestones.data ?? [],
          labels: labels.data ?? [],
          showReview: project.data?.reviewRequired ?? false,
        }),
        q,
      )
    : [];
  const active = actions[cursor];

  const patch = (input: UpdateTaskInput) =>
    update.mutate(
      { id: target.taskId, projectId: target.projectId, patch: input },
      { onSuccess: () => void qc.invalidateQueries({ queryKey: keys.searches() }) },
    );

  const run = (a: TaskAction) => {
    switch (a.kind) {
      case 'open':
        navigate(taskPath(target.projectId, target.taskId));
        onDone();
        return;
      case 'copy-id':
        copy(target.taskId);
        return;
      case 'status':
        if (!a.current) patch({ status: a.status });
        return;
      case 'milestone':
        if (!a.current) patch({ milestoneId: a.milestoneId });
        return;
      case 'label':
        if (task.data) patch({ labelIds: toggleLabel(task.data.labels, a.labelId) });
        return;
    }
  };

  useImperativeHandle(handleRef, () => ({ run: () => active && run(active) }));

  const count = actions.length;
  const activeKey = active ? `action:${active.key}` : null;
  useLayoutEffect(() => onState({ count, activeKey }), [onState, count, activeKey]);

  return (
    <div className="flex flex-col gap-1">
      <div className="truncate px-2.5 text-[11px] font-semibold tracking-wide text-muted uppercase">
        Actions: {target.title}
      </div>
      <div id="palette-results" role="listbox" aria-label={`Actions for ${target.title}`}>
        {actions.map((a, i) => (
          <ActionRow key={a.key} action={a} active={i === cursor} onPick={() => run(a)} onHover={() => onHover(i)} />
        ))}
      </div>
      {task.isPending && <p className="px-2.5 text-sm text-muted">Loading the task…</p>}
      {task.data && actions.length === 0 && <p className="px-2.5 text-sm text-muted">No action matches “{q}”.</p>}
      <MutationError error={task.error} className="px-2.5" />
      <MutationError error={update.error} prefix="Could not update the task: " className="px-2.5" />
      <p aria-live="polite" className="px-2.5 text-xs text-green-text">
        {copied === 'ok' ? 'Task id copied.' : copied === 'failed' ? 'Could not copy the id.' : ''}
      </p>
    </div>
  );
}
