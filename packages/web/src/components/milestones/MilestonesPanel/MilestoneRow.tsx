import { Link } from 'react-router';
import type { MilestoneWithCounts } from '@awm/shared';
import { milestoneTasksHref } from '@/lib/nav/hrefs';
import { Button } from '@/components/ui/Button';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { Tip } from '@/components/ui/Tooltip';
import { MilestoneCaption } from '@/components/milestones/MilestoneCaption';
import { MilestoneBurnDown } from '@/components/milestones/MilestoneBurnDown';
import { MilestoneRiskChip } from '@/components/milestones/MilestoneRiskChip';
import { MilestoneTasks } from '@/components/milestones/MilestoneTasks';

/**
 * One milestone: name + risk chip, description, progress bar, caption (done of total · ETA, open / blocked chips); click = edit; "Show tasks" link; the
 * expandable "Tasks (N)" list under it.
 */
export function MilestoneRow({ projectId, milestone: m, onEdit }: { projectId: string; milestone: MilestoneWithCounts; onEdit: () => void }) {
  return (
    <li className="flex flex-col">
      <div className="flex items-center gap-3 px-3.5 py-2.5">
        <Tip content="Edit milestone">
          <button type="button" className="min-w-0 flex-1 rounded-ctl text-left transition-colors hover:bg-bg" onClick={onEdit}>
            <span className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-semibold">{m.name}</span>
              <MilestoneRiskChip projectId={projectId} milestone={m} />
            </span>
            {m.description && <span className="block truncate text-xs text-muted">{m.description}</span>}
            {m.taskCounts.total > 0 && (
              <span className="mt-1 block max-w-[220px]">
                <ProgressBar counts={m.taskCounts} />
              </span>
            )}
            <span className="mt-1 block">
              <MilestoneCaption projectId={projectId} milestone={m} />
            </span>
          </button>
        </Tip>
        <Tip content="Open the List tab filtered by this milestone">
          <Button asChild className="shrink-0">
            <Link to={milestoneTasksHref(projectId, m.id)}>Show tasks</Link>
          </Button>
        </Tip>
      </div>
      <MilestoneTasks projectId={projectId} milestone={m} />
      {m.taskCounts.total > 0 && <MilestoneBurnDown projectId={projectId} milestone={m} />}
    </li>
  );
}
