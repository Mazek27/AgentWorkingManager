import type { BoardGrouping, Status, TaskCard as TaskCardItem, TaskRef, WorkerCurrentRun } from '@awm/shared';
import { DndContext, DragOverlay } from '@dnd-kit/core';
import { type ReactNode, useMemo, useRef } from 'react';
import { ColumnHeader } from '@/components/board/KanbanColumn';
import { MutationError } from '@/components/common/MutationError';
import { TaskCard } from '@/components/tasks/TaskCard';
import { useCollapsedLanes } from '@/hooks/useCollapsedLanes';
import type { ArrowKey } from '@/lib/tasks/board';
import type { WipStatus } from '@/lib/tasks/priority';
import { statusLabel } from '@/lib/tasks/status';
import { buildLanes, cardId, cellId, type Lane, type LaneContext, type LaneIndexEntry } from '@/lib/tasks/swimlanes';
import { cn } from '@/lib/utils';
import { withPendingDrops } from './pending';
import { SwimlaneCard, SwimlaneCell } from './SwimlaneCell';
import { SWIMLANE_GRID, SwimlaneRow } from './SwimlaneRow';
import { dropFor, useSwimlaneDrag } from './useSwimlaneDrag';

/**
 * The Board grouped into swimlane rows (`?group=agent|priority|label|milestone|field:<fieldId>`, CONTRACT "Board
 * swimlanes"; a field grouping needs that field in `fields`): a
 * header strip with the status columns (hidden below `md`, where each cell shows its own caption), then one
 * collapsible row per lane (`buildLanes`; collapsed rows remembered per browser), each with the same columns, and
 * a footer strip with each column's "load more". Dragging a card (by its handle) into another cell sends ONE
 * `PATCH /api/tasks/:id` with the cell's status and the row's value (`dropPatch`); cells where that makes no sense
 * are dimmed with the reason while a card is dragged. No reordering inside a cell (cells keep the project order).
 */
export function KanbanSwimlanes({
  projectId,
  group,
  tasks,
  workerRuns,
  taskIndex,
  agents,
  labels = [],
  milestones,
  fields,
  sprints,
  columns,
  mobileColumn,
  totals,
  partial,
  laneIndex,
  columnEnd,
  wip,
  archivable = 0,
  onArchive,
  onHide,
  onKeyMove,
  announce,
}: {
  projectId: string;
  group: BoardGrouping;
  tasks: TaskCardItem[];
  /** Open worker run per task id (`runsByTask`): the card shows its phase chip. */
  workerRuns?: ReadonlyMap<string, WorkerCurrentRun>;
  taskIndex?: Map<string, TaskRef>;
  agents?: LaneContext['agents'];
  labels?: NonNullable<LaneContext['labels']>;
  milestones?: LaneContext['milestones'];
  /** The project's custom fields (field grouping: lanes, titles, colours, drop rules). */
  fields?: LaneContext['fields'];
  /** The project's sprints (sprint grouping: lanes, titles, drop rules). */
  sprints?: LaneContext['sprints'];
  /** The visible status columns, in board order. */
  columns: readonly Status[];
  /** The one status column the phone board shows below `md` (absent = all stack). */
  mobileColumn?: Status;
  totals?: Partial<Record<Status, number>>;
  partial?: Partial<Record<Status, boolean>>;
  /** The unfiltered task index: row counts are exact over all pages (absent = loaded count, `n+` while partial). */
  laneIndex?: readonly LaneIndexEntry[];
  columnEnd?: (status: Status) => ReactNode;
  wip?: WipStatus;
  archivable?: number;
  onArchive?: () => void;
  onHide?: (status: Status) => void;
  /** Alt+Arrow on a focused card (absent = keyboard moves off, e.g. while filters are active). */
  onKeyMove?: (taskId: string, key: ArrowKey) => void;
  /** The board's polite live region; `notice` also shows the text above the board. */
  announce: (text: string, notice?: boolean) => void;
}) {
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const lanesRef = useRef<Lane[]>([]);
  const laneTitle = (key: string) => lanesRef.current.find((l) => l.key === key)?.title ?? key;
  const drag = useSwimlaneDrag({ projectId, group, fields, sprints, byId, laneTitle, announce });
  const { collapsed, toggle } = useCollapsedLanes(projectId, group);

  const shown = useMemo(() => withPendingDrops(tasks, drag.pending, labels), [tasks, drag.pending, labels]);
  const shownById = useMemo(() => new Map(shown.map((t) => [t.id, t])), [shown]);
  const lanes = useMemo(
    () =>
      buildLanes(
        group,
        shown,
        { agents, labels, milestones, fields, sprints },
        { keepEmpty: drag.active !== null, index: laneIndex },
      ),
    [group, shown, agents, labels, milestones, fields, sprints, drag.active, laneIndex],
  );
  lanesRef.current = lanes;
  const rowPartial = columns.some((s) => !!partial?.[s]);
  const loadedIn = (s: Status) => shown.reduce((n, t) => n + (t.status === s ? 1 : 0), 0);

  return (
    <div className="flex flex-col gap-3">
      <MutationError error={drag.error} prefix="Could not move the task: " />
      <div className={cn(SWIMLANE_GRID, 'hidden md:grid')} data-swimlane-header>
        {columns.map((status) => (
          <ColumnHeader
            key={status}
            status={status}
            count={totals?.[status] ?? loadedIn(status)}
            archivable={status === 'done' ? archivable : 0}
            onArchive={onArchive}
            wip={status === 'in_progress' ? wip : undefined}
            onHide={onHide ? () => onHide(status) : undefined}
            className={mobileColumn && status !== mobileColumn ? 'max-md:hidden' : undefined}
          />
        ))}
      </div>
      <DndContext {...drag.dndProps}>
        {lanes.length === 0 && <p className="py-6 text-center text-xs text-muted">No tasks</p>}
        {lanes.map((lane) => (
          <SwimlaneRow
            key={lane.key}
            group={group}
            lane={lane}
            partial={rowPartial}
            collapsed={collapsed.has(lane.key) && drag.active === null}
            onToggle={() => toggle(lane.key)}
          >
            {columns.map((status) => {
              const id = cellId(status, lane.key);
              const ids = lane.tasksByStatus[status];
              const result = drag.active ? dropFor(group, drag.active, id, { fields, sprints }) : null;
              return (
                <SwimlaneCell
                  key={status}
                  id={id}
                  status={status}
                  laneKey={lane.key}
                  count={ids.length}
                  dragging={drag.active !== null}
                  refused={result && 'refuse' in result ? result.refuse : undefined}
                  className={mobileColumn && status !== mobileColumn ? 'max-md:hidden' : undefined}
                >
                  {ids.map((taskId) => {
                    const task = shownById.get(taskId)!;
                    return (
                      <SwimlaneCard
                        key={taskId}
                        id={cardId(lane.key, taskId)}
                        taskId={taskId}
                        disabled={!!task.archivedAt}
                        pending={drag.pending.has(taskId)}
                        onKeyMove={onKeyMove ? (key) => onKeyMove(taskId, key) : undefined}
                        workerRun={workerRuns?.get(taskId)}
                      >
                        <TaskCard task={task} taskIndex={taskIndex} variant="board" />
                      </SwimlaneCard>
                    );
                  })}
                </SwimlaneCell>
              );
            })}
          </SwimlaneRow>
        ))}
        <DragOverlay>
          {drag.active && (
            <div className="rounded-board shadow-lg">
              <TaskCard task={drag.active.task} taskIndex={taskIndex} variant="board" />
            </div>
          )}
        </DragOverlay>
      </DndContext>
      {columnEnd && (
        <div className={SWIMLANE_GRID} data-swimlane-footer>
          {columns.map((status) => (
            <div
              key={status}
              className={cn('flex flex-col gap-1', mobileColumn && status !== mobileColumn && 'max-md:hidden')}
            >
              {partial?.[status] && <p className="px-1 text-xs text-muted md:hidden">{statusLabel(status)}</p>}
              {columnEnd(status)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
