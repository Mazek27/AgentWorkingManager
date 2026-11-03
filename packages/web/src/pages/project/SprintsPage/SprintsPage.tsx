import type { SprintWithStats } from '@awm/shared';
import { useState } from 'react';
import { useSprints } from '@/api/queries';
import { useSprintTasks } from '@/api/queries/sprints';
import { EmptyState } from '@/components/common/EmptyState';
import { EmptyCalendar } from '@/components/common/illustrations';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { TabBarSlot } from '@/components/shell/TabBarSlot';
import { CompleteSprintDialog } from '@/components/sprints/CompleteSprintDialog';
import { SprintForm } from '@/components/sprints/SprintForm';
import { SprintHeader } from '@/components/sprints/SprintHeader';
import { SprintList } from '@/components/sprints/SprintList';
import { SprintPlanning } from '@/components/sprints/SprintPlanning';
import { SprintTaskSection } from '@/components/sprints/SprintTaskSection';
import { SprintVelocityChart } from '@/components/sprints/SprintVelocityChart';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { useEditDialog } from '@/hooks/useEditDialog';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import {
  DEFAULT_SPRINT_MODE,
  formatHours,
  parseSprintMode,
  plannedHoursFooter,
  type SprintMode,
  sprintTaskSplit,
  todayLocal,
} from '@/lib/sprints/sprints';

const MODES: ReadonlyArray<{ id: SprintMode; label: string; tip: string }> = [
  { id: 'overview', label: 'Overview', tip: 'The active sprint, planned and completed sprints' },
  { id: 'planning', label: 'Planning', tip: 'Plan the backlog into sprints' },
];

/**
 * `/projects/:id/sprints` (CONTRACT "Sprints"): Overview | Planning in the tab bar (URL `?mode=planning`, remembered in this browser, scope `sprints`, a URL param wins) and "New
 * sprint". Overview: the active sprint with its tasks / hours bars (Complete opens the carry-over dialog), its open
 * (Planned) and done (Completed) tasks, the other sprints (planned: Start, Edit, Delete; completed: read-only, frozen
 * stats) and the velocity bars. Live via `sprint.changed` / `task.changed`.
 */
export function SprintsPage() {
  const { project } = useProjectLayout();
  const [mode, setMode] = useSearchParamState('mode', parseSprintMode, {
    default: DEFAULT_SPRINT_MODE,
    persist: 'sprints',
  });
  const sprints = useSprints(project.id);
  const edit = useEditDialog<SprintWithStats>();
  const [completing, setCompleting] = useState<SprintWithStats | null>(null);
  const today = todayLocal();

  const all = sprints.data ?? [];
  const active = all.find((s) => s.state === 'active');
  const planned = all.filter((s) => s.state === 'planned');
  const completed = all.filter((s) => s.state === 'completed');
  const sprintTasks = useSprintTasks(project.id, { sprint: active?.id ?? '' }, { enabled: active !== undefined });
  const split = sprintTaskSplit(sprintTasks.data ?? []);
  const footer = plannedHoursFooter(split.planned);

  return (
    <div className="flex min-w-0 max-w-[860px] flex-col gap-4">
      <TabBarSlot placement="inline-wide">
        <div className="flex flex-wrap items-center justify-end gap-2">
          <SegmentedControl
            aria-label="Sprints view"
            triggerClassName="py-1 leading-[19px]"
            options={MODES}
            value={mode}
            onChange={setMode}
          />
          {/* 33px like the compact segmented control next to it: 2 x 1px border + 2 x 6px padding + 19px line. */}
          <Button onClick={edit.openNew} className="py-1.5 leading-[19px]">
            New sprint
          </Button>
        </div>
      </TabBarSlot>

      <p className="text-[13px] text-muted">
        Sprints are time boxes; tasks carry over to the next sprint when you complete this one.
      </p>

      {sprints.isPending && <Loading />}
      <MutationError error={sprints.error} prefix="Could not load sprints: " />
      {mode === 'overview' && <MutationError error={sprintTasks.error} prefix="Could not load the sprint's tasks: " />}

      {sprints.data && mode === 'planning' && <SprintPlanning projectId={project.id} sprints={all} />}

      {sprints.data && mode === 'overview' && (
        <>
          {active ? (
            <>
              <SprintHeader
                sprint={active}
                today={today}
                onEdit={() => edit.openEdit(active)}
                onComplete={() => setCompleting(active)}
                inProgress={split.inProgress}
              />
              <SprintTaskSection
                title="Planned"
                tasks={split.planned}
                loading={sprintTasks.isPending}
                emptyText="Nothing left to do in this sprint."
                footer={
                  <>
                    <span>Planned:</span>
                    <Badge tone="neutral" mono ring>
                      {formatHours(footer.estimatedMinutes)}
                    </Badge>
                    {footer.unestimated > 0 && (
                      <Badge tone="amber" mono ring>
                        {footer.unestimated} unestimated
                      </Badge>
                    )}
                  </>
                }
              />
              <SprintTaskSection
                title="Completed"
                tasks={split.completed}
                loading={sprintTasks.isPending}
                emptyText="No tasks done in this sprint yet."
              />
            </>
          ) : all.length === 0 ? (
            <EmptyState
              title="No active sprint"
              illustration={<EmptyCalendar className="h-auto w-full" />}
              description="Create a sprint with New sprint, plan tasks into it and start it."
            />
          ) : (
            <SectionCard title="No active sprint">
              <p className="text-sm text-muted">
                {planned.length > 0
                  ? 'Start a planned sprint below.'
                  : 'Create a sprint with New sprint, plan tasks into it and start it.'}
              </p>
            </SectionCard>
          )}

          {(planned.length > 0 || completed.length > 0) && (
            <SectionCard title="Other sprints">
              {planned.length > 0 && (
                <div className="flex flex-col gap-1">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">Planned</p>
                  <SprintList
                    compact
                    projectId={project.id}
                    kind="planned"
                    sprints={planned}
                    hasActive={active !== undefined}
                    onEdit={edit.openEdit}
                  />
                </div>
              )}
              {completed.length > 0 && (
                <div className="flex flex-col gap-1">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">Completed</p>
                  <SprintList
                    compact
                    projectId={project.id}
                    kind="completed"
                    sprints={completed}
                    hasActive={active !== undefined}
                    onEdit={edit.openEdit}
                  />
                </div>
              )}
            </SectionCard>
          )}

          <SectionCard title="Velocity">
            <SprintVelocityChart sprints={all} variant="simple" />
          </SectionCard>
        </>
      )}

      <Dialog {...edit.dialogProps}>
        {edit.target !== null && (
          <DialogContent title={edit.isNew ? 'New sprint' : 'Edit sprint'}>
            <div key={edit.key}>
              <SprintForm projectId={project.id} sprint={edit.item} onDone={edit.close} />
            </div>
          </DialogContent>
        )}
      </Dialog>
      <CompleteSprintDialog sprint={completing} planned={planned} onClose={() => setCompleting(null)} />
    </div>
  );
}
