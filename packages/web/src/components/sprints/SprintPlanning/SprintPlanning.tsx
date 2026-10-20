import type { SprintWithStats } from '@awm/shared';
import { DndContext, type DragEndEvent, KeyboardSensor, PointerSensor, useSensor, useSensors } from '@dnd-kit/core';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { invalidateSprints } from '@/api/queries/invalidation';
import { useSprintTasks } from '@/api/queries/sprints';
import { useBulkUpdateTasks, useUpdateTask } from '@/api/queries/tasks';
import { MutationError } from '@/components/common/MutationError';
import { Badge } from '@/components/ui/Badge';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import { countLabel } from '@/lib/format';
import {
  BACKLOG_STATUSES,
  dropMove,
  filterPlanningTasks,
  type PlanningPanelId,
  pickPlanningSprint,
  planningLoad,
  selectableSprints,
  selectedIds,
  sortPlanningTasks,
  toggleSelected,
} from '@/lib/sprints/planning';
import { daysLeft, formatHours } from '@/lib/sprints/sprints';
import { PlanningPanel } from './PlanningPanel';

export interface SprintPlanningProps {
  projectId: string;
  sprints: SprintWithStats[];
}

const NO_SPRINT_TEXT = 'Create a sprint first to plan tasks into it.';

/**
 * Sprint planning: the backlog (open tasks without a sprint) on the left, the target sprint on the right. Tasks move
 * with the `+` / `-` buttons, in bulk through the checkboxes or by dragging a row onto the other panel; the sprint's
 * estimate sum follows the list live. The target sprint is `?sprint=` (default: the active one, else the first planned).
 */
export function SprintPlanning({ projectId, sprints }: SprintPlanningProps) {
  const qc = useQueryClient();
  const [requested, setRequested] = useSearchParamState<string>('sprint', (raw) => raw ?? '', { default: '' });
  const sprintId = pickPlanningSprint(sprints, requested || null);
  const target = sprints.find((s) => s.id === sprintId);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());

  const backlogQuery = useSprintTasks(projectId, { sprint: 'none', statuses: BACKLOG_STATUSES });
  const sprintQuery = useSprintTasks(projectId, { sprint: sprintId }, { enabled: sprintId !== '' });
  const backlog = useMemo(
    () => filterPlanningTasks(sortPlanningTasks(backlogQuery.data ?? []), query),
    [backlogQuery.data, query],
  );
  const inSprint = useMemo(() => sortPlanningTasks(sprintQuery.data ?? []), [sprintQuery.data]);
  const load = planningLoad(inSprint);

  const update = useUpdateTask();
  const bulk = useBulkUpdateTasks(projectId);
  const settle = () => invalidateSprints(qc, projectId);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor),
  );

  const move = (id: string, to: string | null) => {
    update.mutate({ id, projectId, patch: { sprintId: to } }, { onSettled: settle });
    setSelected((s) => (s.has(id) ? toggleSelected(s, id) : s));
  };
  const moveMany = (ids: string[], to: string | null) => {
    if (ids.length === 0) return;
    bulk.mutate({ ids, patch: { sprintId: to } }, { onSettled: settle });
    setSelected(new Set());
  };
  const onDragEnd = (e: DragEndEvent) => {
    const from = e.active.data.current?.from as PlanningPanelId | undefined;
    const m = from ? dropMove(from, e.over ? String(e.over.id) : null, sprintId) : null;
    if (m) move(String(e.active.id), m.sprintId);
  };

  const backlogSelected = selectedIds(selected, backlog);
  const sprintSelected = selectedIds(selected, inSprint);
  const options = selectableSprints(sprints).map((s) => ({
    value: s.id,
    label: s.state === 'active' ? `${s.name} (active)` : `${s.name} (planned)`,
  }));
  const capacityMinutes = target?.capacityHours != null ? Math.round(target.capacityHours * 60) : null;
  const overCapacity = capacityMinutes !== null && load.estimatedMinutes > capacityMinutes;
  const length = target ? daysLeft(target.endDate, target.startDate) + 1 : 0;

  return (
    <div className="flex flex-col gap-3">
      <DndContext sensors={sensors} onDragEnd={onDragEnd}>
        <div className="grid gap-4 md:grid-cols-2">
          <PlanningPanel
            id="backlog"
            title="Backlog"
            controls={
              <Input
                size="sm"
                type="search"
                aria-label="Search the backlog"
                placeholder="Search the backlog"
                maxLength={200}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            }
            summary={`${countLabel(backlog.length, 'open task')} without a sprint`}
            tasks={backlog}
            loading={backlogQuery.data === undefined && backlogQuery.isPending}
            emptyText={query.trim() ? 'No backlog task matches.' : 'The backlog is empty.'}
            selected={selected}
            onToggle={(id) => setSelected((s) => toggleSelected(s, id))}
            onMove={(id) => move(id, sprintId)}
            bulkLabel="Add selected"
            bulkCount={backlogSelected.length}
            onBulk={() => moveMany(backlogSelected, sprintId)}
            disabled={sprintId === ''}
          />
          <PlanningPanel
            id="sprint"
            title={target ? target.name : 'Sprint'}
            controls={
              options.length > 0 && (
                <Select
                  aria-label="Target sprint"
                  size="sm"
                  value={sprintId}
                  onValueChange={setRequested}
                  options={options}
                />
              )
            }
            summary={target ? `${countLabel(load.count, 'task')} in ${countLabel(length, 'day')}` : NO_SPRINT_TEXT}
            footer={
              target && (
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    tone={overCapacity ? 'amber' : 'neutral'}
                    mono
                    ring
                    tip={overCapacity ? 'Planned work exceeds the sprint capacity' : undefined}
                  >
                    Planned: {formatHours(load.estimatedMinutes)}
                    {capacityMinutes !== null && ` of ${formatHours(capacityMinutes)}`}
                  </Badge>
                  {load.unestimated > 0 && (
                    <Badge tone="amber" mono ring>
                      {load.unestimated} unestimated
                    </Badge>
                  )}
                </div>
              )
            }
            tasks={inSprint}
            loading={sprintId !== '' && sprintQuery.data === undefined && sprintQuery.isPending}
            emptyText={target ? 'Nothing planned yet. Add tasks from the backlog.' : NO_SPRINT_TEXT}
            selected={selected}
            onToggle={(id) => setSelected((s) => toggleSelected(s, id))}
            onMove={(id) => move(id, null)}
            bulkLabel="Remove selected"
            bulkCount={sprintSelected.length}
            onBulk={() => moveMany(sprintSelected, null)}
          />
        </div>
      </DndContext>
      <MutationError error={update.error ?? bulk.error} size="13" prefix="Could not move the tasks: " />
    </div>
  );
}
