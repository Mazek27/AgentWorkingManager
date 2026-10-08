import type { SubtaskMetrics } from '@awm/shared';
import { StatusStackBar } from '@/components/ui/StatusStackBar';
import { formatDuration } from '@/lib/format';
import { proportionPct, totalMs } from '@/lib/metrics';
import { ROW } from './rowGrid';
import { barTitle } from './barTitle';

export function SubtaskStatusRow({ subtask, maxMs }: { subtask: SubtaskMetrics; maxMs: number }) {
  const total = totalMs(subtask.statusMs);
  return (
    <li className={ROW}>
      <span />
      <span className={`truncate pl-4 text-[13px] ${subtask.deleted ? 'text-muted line-through' : 'text-fg-body'}`} title={subtask.title}>
        {subtask.title}
      </span>
      <StatusStackBar
        values={subtask.statusMs}
        palette="metrics"
        size="sm"
        title={barTitle(subtask.statusMs)}
        style={{ width: `max(6px, ${proportionPct(total, maxMs)}%)` }}
      />
      <span className="text-right text-xs tabular-nums text-muted">{formatDuration(total)}</span>
    </li>
  );
}
