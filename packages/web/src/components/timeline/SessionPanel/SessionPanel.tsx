import { Link } from 'react-router';
import type { TimelineLane, TimelineSession } from '@awm/shared';
import { sessionDurationMs, sessionTaskNotes, sessionTitle, type SessionTaskNote, type Win } from '@/lib/activity/timeline';
import { ModelChip } from '@/components/common/ModelChip';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { countLabel, formatDuration } from '@/lib/format';
import { taskPath } from '@/lib/nav/hrefs';
import { cn } from '@/lib/utils';

const NOTE_CLASSES: Record<SessionTaskNote['tone'], string> = {
  green: 'text-green-deep',
  amber: 'text-amber-text',
  purple: 'text-purple-text',
};

/**
 * "Selected session" card below the chart: eyebrow, `main · 12:26 to now`, Data rings (duration, `23 writes`, `3 tasks`, model chip) and `still running`
 * and the "Tasks touched" list (task links with a right-hand note derived from the lane's markers: `marked done`,
 * `marked blocked`, `asked a question`). Without a selection it shows how to pick one.
 */
export function SessionPanel({
  lane,
  session,
  win,
  projectId,
  titles,
  pinned,
  onClose,
  model,
}: {
  lane: TimelineLane | null;
  session: TimelineSession | null;
  win: Win;
  projectId: string;
  titles: Map<string, string>;
  pinned: boolean;
  onClose: () => void;
  /** The session's model when known (the timeline data has none yet): shown as a `ModelChip`. */
  model?: string | null;
}) {
  const notes = lane && session ? sessionTaskNotes(lane, session, win.nowMs) : new Map<string, SessionTaskNote>();
  return (
    <Card as="section" aria-label="Selected session" aria-live="polite" className="flex flex-wrap gap-6 px-[18px] py-4">
      <div className="flex min-w-0 flex-[1_1_220px] flex-col gap-0.5">
        <Eyebrow as="span">Selected session</Eyebrow>
        {lane && session ? (
          <>
            <span className="text-[17px] font-semibold">{sessionTitle(lane.name, session, win)}</span>
            <span className="flex flex-wrap items-center gap-1.5" data-session-chips="">
              <Badge mono ring>
                {formatDuration(sessionDurationMs(session, win.nowMs))}
              </Badge>
              <Badge mono ring>
                {countLabel(session.eventCount, 'write')}
              </Badge>
              <Badge mono ring>
                {countLabel(session.taskIds.length, 'task')}
              </Badge>
              {model && <ModelChip model={model} />}
              {session.open && <span className="text-muted">still running</span>}
            </span>
          </>
        ) : (
          <span className="text-muted">Hover, focus or tap a bar for its tasks; click to keep the details open.</span>
        )}
      </div>
      {lane && session && (
        <div className="flex min-w-0 flex-[2_1_360px] flex-col gap-1.5">
          <span className="flex items-center justify-between gap-3">
            <Eyebrow as="span">Tasks touched</Eyebrow>
            {pinned && (
              <Button variant="link" onClick={onClose} aria-label="Close session details">
                Close
              </Button>
            )}
          </span>
          {session.taskIds.length === 0 && <span className="text-muted">No task touched (registration, notes, messages).</span>}
          {session.taskIds.map((id) => {
            const title = titles.get(id);
            const note = notes.get(id);
            const right = note && <span className={cn('shrink-0 text-[13px]', NOTE_CLASSES[note.tone])}>{note.text}</span>;
            return title ? (
              <Link key={id} to={taskPath(projectId, id)} className="flex justify-between gap-3 hover:text-accent">
                <span className="min-w-0 truncate">{title}</span>
                {right}
              </Link>
            ) : (
              <span key={id} className="flex justify-between gap-3">
                <span className="italic text-muted">deleted task</span>
                {right}
              </span>
            );
          })}
        </div>
      )}
    </Card>
  );
}
