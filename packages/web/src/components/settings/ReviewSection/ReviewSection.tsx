import type { Project } from '@awm/shared';
import { useUpdateProject } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';

/**
 * The project's review gate as the "Review gate" section of the Settings tab (CONTRACT "Review gate"): one checkbox
 * that PATCHes `reviewRequired`. On: agents finish with "In review" instead of "Done" and a human approves the task
 * (task page or Inbox "To review") or sends it back. Off: today's flow; tasks already in review stay there until
 * someone moves them.
 */
export function ReviewSection({ project }: { project: Project }) {
  const update = useUpdateProject();
  const on = project.reviewRequired;
  return (
    <SectionCard
      id="review"
      title="Review gate"
      intro="Agents finish tasks with In review instead of Done; you approve them or send them back with a comment."
    >
      <label className="flex cursor-pointer items-start gap-2.5 text-sm">
        <input
          type="checkbox"
          className="mt-0.5 size-4 accent-accent"
          checked={on}
          disabled={update.isPending}
          onChange={(e) => update.mutate({ id: project.id, patch: { reviewRequired: e.target.checked } })}
        />
        <span className="flex flex-col gap-0.5">
          <span className="font-semibold">Require human review before done</span>
          <span className="text-muted">
            {on
              ? 'On: done from an agent is rejected; tasks waiting for you are in the In review column and the Inbox "To review" tab.'
              : 'Off: agents set their tasks to done themselves. Tasks of awm worker still wait for your review.'}
          </span>
        </span>
      </label>
      <MutationError error={update.error} />
    </SectionCard>
  );
}
