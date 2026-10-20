import type { MilestonePageItem } from '@awm/shared';
import { useState } from 'react';
import { MilestoneCaption } from '@/components/milestones/MilestoneCaption';
import { milestoneProgressText } from '@/components/milestones/MilestoneForm/milestoneProgressText';
import { MilestoneRiskChip } from '@/components/milestones/MilestoneRiskChip';
import { MilestoneTasks } from '@/components/milestones/MilestoneTasks';
import { MilestoneTaskList } from '@/components/milestones/MilestoneTasks/MilestoneTaskList';
import { Icon } from '@/components/ui/Icon';
import { StatusStackBar } from '@/components/ui/StatusStackBar';
import { Tip } from '@/components/ui/Tooltip';
import { localToday, shortDate } from '@/lib/tasks/dueDate';

/**
 * One milestone, full-bleed: flag, name (edit button), due date, risk chip; description; 6px status bar; caption
 * (done of total, ETA, open / blocked chips, Show / Hide tasks toggle); the task panel below while open. The forecast
 * is fetched once here and handed to the chip and the caption.
 */
export function MilestoneRow({
  projectId,
  milestone: m,
  onEdit,
  defaultOpen = false,
}: {
  projectId: string;
  milestone: MilestonePageItem;
  onEdit: () => void;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const { total } = m.taskCounts;
  const forecast = m.forecast;
  return (
    <li className="flex flex-col gap-2 px-5 py-3.5">
      <div className="flex items-center gap-2">
        <span className="shrink-0 text-muted">
          <Icon name="flag" />
        </span>
        <span className="flex min-w-0 flex-1">
          <Tip content="Edit milestone">
            <button
              type="button"
              className="min-w-0 truncate rounded-ctl text-left text-[14px] font-semibold hover:underline"
              onClick={onEdit}
            >
              {m.name}
            </button>
          </Tip>
        </span>
        {m.dueDate && <span className="shrink-0 text-xs text-muted">due {shortDate(m.dueDate, localToday())}</span>}
        <MilestoneRiskChip milestone={m} forecast={forecast} />
      </div>
      {m.description && <p className="truncate text-xs text-muted">{m.description}</p>}
      {total > 0 && (
        <StatusStackBar
          values={m.taskCounts}
          palette="projects"
          size="xs"
          label={milestoneProgressText(m.taskCounts)}
          className="w-full"
        />
      )}
      <MilestoneCaption
        milestone={m}
        forecast={forecast}
        action={
          total > 0 ? <MilestoneTasks milestoneId={m.id} open={open} onToggle={() => setOpen((o) => !o)} /> : undefined
        }
      />
      {open && <MilestoneTaskList id={`milestone-tasks-${m.id}`} projectId={projectId} milestone={m} />}
    </li>
  );
}
