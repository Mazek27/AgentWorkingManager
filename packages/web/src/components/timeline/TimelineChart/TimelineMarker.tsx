import type { TimelineMarker as TimelineMarkerData } from '@awm/shared';
import { Link } from 'react-router';
import { formatClock } from '@/lib/format';
import { taskPath } from '@/lib/hrefs';
import { MARKER_CLASSES, MARKER_LABELS, toPercent } from '@/lib/timeline';
import type { Win } from './types';

/** Marker: 9px square rotated 45° at the top of the lane (done green, blocked amber, question purple). */
export function TimelineMarker({ marker, win, projectId, titles }: { marker: TimelineMarkerData; win: Win; projectId: string; titles: Map<string, string> }) {
  const at = Date.parse(marker.at);
  const title = marker.taskId ? titles.get(marker.taskId) : undefined;
  const label = `${MARKER_LABELS[marker.kind]}${marker.subtaskId ? ' (subtask)' : ''}: ${title ?? 'deleted task'}, ${formatClock(at)}`;
  const className = `absolute top-[10px] block size-[9px] -translate-x-1/2 rotate-45 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${MARKER_CLASSES[marker.kind]}`;
  const style = { left: `${toPercent(at, win.fromMs, win.toMs)}%` };
  return title && marker.taskId ? (
    <Link to={taskPath(projectId, marker.taskId)} className={className} style={style} title={label} aria-label={label} />
  ) : (
    <span tabIndex={0} className={className} style={style} title={label} aria-label={label} />
  );
}
