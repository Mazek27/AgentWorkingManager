import type { Project } from '@awm/shared';
import { Link } from 'react-router';
import { useQuestionsAcross, useUpdateProject } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { useTick } from '@/hooks/useTick';
import { absoluteTime, countLabel } from '@/lib/format';
import { ownerAwayActive } from '@/lib/projects/projects';

/**
 * Under the project tabs: "Owner away (until ...)" with "Turn off" while active, and the link to the pending
 * provisional decisions (away or not). Renders nothing otherwise.
 */
export function OwnerAwayBanner({ project }: { project: Project }) {
  const now = useTick();
  const update = useUpdateProject();
  const pending = useQuestionsAcross('provisional').data.filter((q) => q.projectId === project.id).length;
  const active = ownerAwayActive(project, now);
  if (!active && pending === 0) return null;
  const until = project.ownerAway?.until;
  return (
    <section
      aria-label="Owner away"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-ctl border border-line bg-surface px-3 py-2 text-[13px]"
    >
      {active && (
        <>
          <span className="font-semibold">Owner away{until ? ` until ${absoluteTime(until)}` : ''}</span>
          <Button
            variant="link"
            disabled={update.isPending}
            onClick={() => update.mutate({ id: project.id, patch: { ownerAway: null } })}
          >
            Turn off
          </Button>
        </>
      )}
      {pending > 0 && (
        <Button asChild variant="link" className="ml-auto font-semibold">
          <Link to={`/inbox?tab=provisional&project=${encodeURIComponent(project.id)}`}>
            {countLabel(pending, 'provisional decision')} to review
          </Link>
        </Button>
      )}
      <MutationError error={update.error} />
    </section>
  );
}
