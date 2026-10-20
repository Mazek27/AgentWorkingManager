import type { BoardGrouping, TaskCard, UpdateTaskInput } from '@awm/shared';
import {
  type CollisionDetection,
  closestCorners,
  type DndContextProps,
  type DragEndEvent,
  type DragStartEvent,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  type UniqueIdentifier,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { useState } from 'react';
import { useUpdateTask } from '@/api/queries';
import { statusLabel } from '@/lib/tasks/status';
import {
  type DropResult,
  dropPatch,
  type LaneContext,
  parseCardId,
  parseCellId,
  parseLaneKey,
} from '@/lib/tasks/swimlanes';
import type { PendingDrops } from './pending';

/** The card being dragged: its task and the lane it was picked up from (a multi-label card is in several). */
export interface ActiveCard {
  id: string;
  task: TaskCard;
  laneKey: string;
  laneValue: string | null;
}

/** Cells under the pointer; the keyboard sensor (no pointer) uses the closest corners. */
export const swimlaneCollision: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  return hits.length > 0 ? hits : closestCorners(args);
};

/** What dropping `active` on cell `cellDndId` would do (null = nothing to do / not a cell); `ctx.fields` / `ctx.sprints` for a field / sprint grouping. */
export function dropFor(
  group: BoardGrouping,
  active: ActiveCard,
  cellDndId: UniqueIdentifier,
  ctx: Pick<LaneContext, 'fields' | 'sprints'> = {},
): DropResult {
  const cell = parseCellId(String(cellDndId));
  const lane = cell && parseLaneKey(cell.laneKey);
  if (!cell || !lane) return null;
  return dropPatch(group, active.task, active.laneValue, lane.value, cell.status, ctx);
}

/**
 * The dnd-kit side of the swimlane board: sensors (pointer with a 4px threshold, keyboard), the active card, and the
 * drop: `dropPatch` for the target cell, then ONE `PATCH /api/tasks/:id` carrying the status and the row's field. The
 * dropped task is held in `pending` (rendered in its target cell, dimmed) until the request settles; a refused drop
 * only announces why. `laneTitle` names a lane key for the announcements. Spread `dndProps` on `DndContext`.
 */
export function useSwimlaneDrag({
  projectId,
  group,
  fields,
  sprints,
  byId,
  laneTitle,
  announce,
}: {
  projectId: string;
  group: BoardGrouping;
  /** The project's custom fields (a field grouping's drop rules). */
  fields?: LaneContext['fields'];
  /** The project's sprints (a sprint grouping's drop rules). */
  sprints?: LaneContext['sprints'];
  byId: ReadonlyMap<string, TaskCard>;
  laneTitle: (laneKey: string) => string;
  /** Text for the board's polite live region and notice line (refusals). */
  announce: (text: string, notice?: boolean) => void;
}) {
  const update = useUpdateTask();
  const [active, setActive] = useState<ActiveCard | null>(null);
  const [pending, setPending] = useState<PendingDrops>(() => new Map());

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor),
  );

  const activeFrom = (id: UniqueIdentifier): ActiveCard | null => {
    const card = parseCardId(String(id));
    const lane = card && parseLaneKey(card.laneKey);
    const task = card && byId.get(card.taskId);
    return card && lane && task ? { id: String(id), task, laneKey: card.laneKey, laneValue: lane.value } : null;
  };
  const titleOf = (id: UniqueIdentifier) => {
    const card = parseCardId(String(id));
    return (card && byId.get(card.taskId)?.title) ?? 'task';
  };
  const cellName = (id: UniqueIdentifier) => {
    const cell = parseCellId(String(id));
    return cell ? `${laneTitle(cell.laneKey)} / ${statusLabel(cell.status)}` : null;
  };

  const send = (taskId: string, patch: UpdateTaskInput) => {
    setPending((prev) => new Map(prev).set(taskId, patch));
    update.mutate(
      { id: taskId, projectId, patch },
      {
        onSettled: () =>
          setPending((prev) => {
            const next = new Map(prev);
            next.delete(taskId);
            return next;
          }),
      },
    );
  };

  const onDragStart = ({ active: a }: DragStartEvent) => {
    update.reset();
    setActive(activeFrom(a.id));
  };

  const onDragEnd = ({ active: a, over }: DragEndEvent) => {
    const card = active ?? activeFrom(a.id);
    setActive(null);
    if (!card || !over) return;
    const result = dropFor(group, card, over.id, { fields, sprints });
    if (!result) return;
    if ('refuse' in result) {
      announce(`Cannot drop "${card.task.title}" in ${cellName(over.id) ?? 'that cell'}: ${result.refuse}.`, true);
      return;
    }
    send(card.task.id, result.patch);
  };

  const dndProps: DndContextProps = {
    sensors,
    collisionDetection: swimlaneCollision,
    onDragStart,
    onDragEnd,
    onDragCancel: () => setActive(null),
    accessibility: {
      screenReaderInstructions: {
        draggable:
          'To pick up a task, press Space or Enter. Use the arrow keys to move it to another row or column, ' +
          "Space or Enter to drop, Escape to cancel. Dropping in another row sets that row's value. " +
          'Alt plus Left or Right on a focused task moves it to the adjacent column.',
      },
      announcements: {
        onDragStart: ({ active: a }) => `Picked up task "${titleOf(a.id)}".`,
        onDragOver: ({ active: a, over }) => {
          const name = over ? cellName(over.id) : null;
          if (!name) return undefined;
          const card = activeFrom(a.id);
          const result = card ? dropFor(group, card, over!.id, { fields, sprints }) : null;
          const refused = result && 'refuse' in result ? ` Cannot drop here: ${result.refuse}.` : '';
          return `Task "${titleOf(a.id)}" is over ${name}.${refused}`;
        },
        onDragEnd: ({ active: a, over }) => {
          const name = over ? cellName(over.id) : null;
          const card = activeFrom(a.id);
          const result = card && over ? dropFor(group, card, over.id, { fields, sprints }) : null;
          if (result && 'refuse' in result) return `Cannot drop task "${titleOf(a.id)}": ${result.refuse}.`;
          return name && result ? `Dropped task "${titleOf(a.id)}" in ${name}.` : 'Dropped; nothing changed.';
        },
        onDragCancel: ({ active: a }) => `Cancelled; task "${titleOf(a.id)}" returned to its place.`,
      },
    },
  };

  return { active, pending, dndProps, error: update.error };
}
