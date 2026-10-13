import type { Project } from '@awm/shared';
import { useUpdateProject } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';

/**
 * The project's acceptance-criteria gate as the "Acceptance criteria" section of the Settings tab (CONTRACT
 * "Acceptance criteria"): one checkbox that PATCHes `requireCriteria`. Off (default): unticked criteria only warn
 * agents when they finish. On: an agent cannot set a task to Done / In review while it has unticked criteria; humans
 * still can.
 */
export function CriteriaGateSection({ project }: { project: Project }) {
  const update = useUpdateProject();
  const on = project.requireCriteria;
  return (
    <SectionCard
      id="criteria"
      title="Acceptance criteria"
      intro="Each task can carry a checklist of acceptance criteria; agents tick the ones they verified before finishing."
    >
      <label className="flex cursor-pointer items-start gap-2.5 text-sm">
        <input
          type="checkbox"
          className="mt-0.5 size-4 accent-accent"
          checked={on}
          disabled={update.isPending}
          onChange={(e) => update.mutate({ id: project.id, patch: { requireCriteria: e.target.checked } })}
        />
        <span className="flex flex-col gap-0.5">
          <span className="font-semibold">Require ticked criteria before an agent finishes</span>
          <span className="text-muted">
            {on
              ? 'On: an agent cannot set a task to done or in review while some of its criteria are unticked; you still can.'
              : 'Off: agents get a warning about unticked criteria but can finish the task.'}
          </span>
        </span>
      </label>
      <MutationError error={update.error} />
    </SectionCard>
  );
}
