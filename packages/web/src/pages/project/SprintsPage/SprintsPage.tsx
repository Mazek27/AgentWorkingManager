import { useState } from 'react';
import type { SprintWithStats } from '@awm/shared';
import { useSprints } from '@/api/queries';
import { CompleteSprintDialog } from '@/components/sprints/CompleteSprintDialog';
import { SprintForm } from '@/components/sprints/SprintForm';
import { SprintHeader } from '@/components/sprints/SprintHeader';
import { SprintList } from '@/components/sprints/SprintList';
import { SprintPlanning } from '@/components/sprints/SprintPlanning';
import { SprintVelocityChart } from '@/components/sprints/SprintVelocityChart';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { TabBarSlot } from '@/components/shell/TabBarSlot';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { useEditDialog } from '@/hooks/useEditDialog';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import { DEFAULT_SPRINT_MODE, parseSprintMode, todayLocal, type SprintMode } from '@/lib/sprints/sprints';

const MODES: ReadonlyArray<{ id: SprintMode; label: string; tip: string }> = [
  { id: 'overview', label: 'Overview', tip: 'The active sprint, planned and completed sprints' },
  { id: 'planning', label: 'Planning', tip: 'Plan the backlog into sprints' },
];

/**
 * `/projects/:id/sprints` (CONTRACT "Sprints"): Overview | Planning in the tab bar (URL `?mode=planning`) and "New
 * sprint". Overview: the active sprint with progress (Complete opens the carry-over dialog), planned sprints (Start,
 * Edit, Delete) and completed ones (read-only, frozen stats). Live via `sprint.changed` / `task.changed`.
 */
export function SprintsPage() {
  const { project } = useProjectLayout();
  const [mode, setMode] = useSearchParamState('mode', parseSprintMode, { default: DEFAULT_SPRINT_MODE });
  const sprints = useSprints(project.id);
  const edit = useEditDialog<SprintWithStats>();
  const [completing, setCompleting] = useState<SprintWithStats | null>(null);
  const today = todayLocal();

  const all = sprints.data ?? [];
  const active = all.find((s) => s.state === 'active');
  const planned = all.filter((s) => s.state === 'planned');
  const completed = all.filter((s) => s.state === 'completed');

  return (
    <div className="flex min-w-0 max-w-[860px] flex-col gap-[18px]">
      <TabBarSlot>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl aria-label="Sprints view" options={MODES} value={mode} onChange={setMode} />
          <Button onClick={edit.openNew}>New sprint</Button>
        </div>
      </TabBarSlot>

      <p className="text-[13px] text-muted">Sprints are time boxes; milestones group tasks by outcome. A task can be in both.</p>

      {sprints.isPending && <Loading />}
      <MutationError error={sprints.error} prefix="Could not load sprints: " />

      {sprints.data && mode === 'planning' && <SprintPlanning projectId={project.id} sprints={all} />}

      {sprints.data && mode === 'overview' && (
        <>
          {active ? (
            <SprintHeader sprint={active} today={today} onEdit={() => edit.openEdit(active)} onComplete={() => setCompleting(active)} />
          ) : (
            <SectionCard title="No active sprint">
              <p className="text-sm text-muted">
                {planned.length > 0 ? 'Start a planned sprint below.' : 'Create a sprint with New sprint, plan tasks into it and start it.'}
              </p>
            </SectionCard>
          )}

          <SectionCard title="Planned" intro="Tasks are planned into a sprint in the Planning view.">
            {planned.length === 0 ? (
              <p className="text-sm text-muted">No planned sprints.</p>
            ) : (
              <SprintList projectId={project.id} kind="planned" sprints={planned} hasActive={active !== undefined} onEdit={edit.openEdit} />
            )}
          </SectionCard>

          <SectionCard title="Completed">
            {completed.length === 0 ? (
              <p className="text-sm text-muted">No completed sprints yet.</p>
            ) : (
              <SprintList projectId={project.id} kind="completed" sprints={completed} hasActive={active !== undefined} onEdit={edit.openEdit} />
            )}
          </SectionCard>

          <SectionCard title="Velocity" intro="Estimated hours of done tasks per completed sprint.">
            <SprintVelocityChart sprints={completed} />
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
