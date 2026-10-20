import type { TimelineMarker as TimelineMarkerData } from '@awm/shared';
import { Link } from 'react-router';
import { Tip } from '@/components/ui/Tooltip';
import { MARKER_CLASSES, MARKER_LABELS, toPercent, type Win } from '@/lib/activity/timeline';
import { formatClock } from '@/lib/format';
import { taskPath } from '@/lib/nav/hrefs';
import { cn } from '@/lib/utils';

/** Marker: 9px square rotated 45° above the lane track (done green, blocked amber, question purple). */
export function TimelineMarker({
  marker,
  win,
  projectId,
  titles,
}: {
  marker: TimelineMarkerData;
  win: Win;
  projectId: string;
  titles: Map<string, string>;
}) {
  const at = Date.parse(marker.at);
  const title = marker.taskId ? titles.get(marker.taskId) : undefined;
  const label = `${MARKER_LABELS[marker.kind]}${marker.subtaskId ? ' (subtask)' : ''}: ${title ?? 'deleted task'}, ${formatClock(at)}`;
  const className = cn(
    'absolute top-[-4px] block size-[9px] -translate-x-1/2 rotate-45 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent',
    MARKER_CLASSES[marker.kind],
  );
  const style = { left: `${toPercent(at, win.fromMs, win.toMs)}%` };
  return (
    <Tip content={label}>
      {title && marker.taskId ? (
        <Link to={taskPath(projectId, marker.taskId)} className={className} style={style} aria-label={label} />
      ) : (
        <span tabIndex={0} role="img" className={className} style={style} aria-label={label} />
      )}
    </Tip>
  );
}
