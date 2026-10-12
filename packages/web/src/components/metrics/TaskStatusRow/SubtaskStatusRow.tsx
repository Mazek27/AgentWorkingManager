import type { SubtaskMetrics } from '@awm/shared';
import { StatusStackBar } from '@/components/ui/StatusStackBar';
import { Tip } from '@/components/ui/Tooltip';
import { formatDuration } from '@/lib/format';
import { barTitle, proportionPct, totalMs } from '@/lib/projects/metrics';
import { cn } from '@/lib/utils';
import { ROW } from './rowGrid';

/** A subtask under an expanded `TaskStatusRow`: indented title (struck through when deleted), small bar, duration. */
export function SubtaskStatusRow({ subtask, maxMs }: { subtask: SubtaskMetrics; maxMs: number }) {
  const total = totalMs(subtask.statusMs);
  return (
    <li className={ROW}>
      <span />
      <Tip content={subtask.title}>
        <span className={cn('truncate pl-4 text-[13px]', subtask.deleted ? 'text-muted line-through' : 'text-fg-body')}>{subtask.title}</span>
      </Tip>
      <StatusStackBar
        values={subtask.statusMs}
        palette="metrics"
        size="sm"
        label={barTitle(subtask.statusMs)}
        style={{ width: `max(6px, ${proportionPct(total, maxMs)}%)` }}
      />
      <span className="text-right text-xs tabular-nums text-muted">{formatDuration(total)}</span>
    </li>
  );
}
