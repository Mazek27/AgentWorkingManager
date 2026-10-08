import { Link } from 'react-router';
import type { TimelineLane, TimelineSession } from '@awm/shared';
import { sessionSubline, sessionTaskNotes, sessionTitle, type SessionTaskNote } from '../../lib/timeline';
import { btnLink, card, eyebrow } from '../../lib/ui';

type Win = { fromMs: number; toMs: number; nowMs: number };

const NOTE_CLASSES: Record<SessionTaskNote['tone'], string> = {
  green: 'text-green-deep',
  amber: 'text-amber-text',
  purple: 'text-purple-text',
};

const taskHref = (projectId: string, taskId: string) => `/projects/${projectId}/tasks/${taskId}`;

/**
 * "Selected session" card below the chart: eyebrow, `main · 12:26 to now`, `1h 12m · 23 writes · still running`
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
}: {
  lane: TimelineLane | null;
  session: TimelineSession | null;
  win: Win;
  projectId: string;
  titles: Map<string, string>;
  pinned: boolean;
  onClose: () => void;
}) {
  const notes = lane && session ? sessionTaskNotes(lane, session, win.nowMs) : new Map<string, SessionTaskNote>();
  return (
    <section aria-label="Selected session" aria-live="polite" className={`${card} flex flex-wrap gap-6 px-[18px] py-4`}>
      <div className="flex min-w-0 flex-[1_1_220px] flex-col gap-0.5">
        <span className={eyebrow}>Selected session</span>
        {lane && session ? (
          <>
            <span className="text-[17px] font-semibold">{sessionTitle(lane.name, session, win)}</span>
            <span className="text-muted">{sessionSubline(session, win.nowMs)}</span>
          </>
        ) : (
          <span className="text-muted">Hover, focus or tap a bar for its tasks; click to keep the details open.</span>
        )}
      </div>
      {lane && session && (
        <div className="flex min-w-0 flex-[2_1_360px] flex-col gap-1.5">
          <span className="flex items-center justify-between gap-3">
            <span className={eyebrow}>Tasks touched</span>
            {pinned && (
              <button type="button" onClick={onClose} className={btnLink} aria-label="Close session details">
                Close
              </button>
            )}
          </span>
          {session.taskIds.length === 0 && <span className="text-muted">No task touched (registration, notes, messages).</span>}
          {session.taskIds.map((id) => {
            const title = titles.get(id);
            const note = notes.get(id);
            const right = note && <span className={`shrink-0 text-[13px] ${NOTE_CLASSES[note.tone]}`}>{note.text}</span>;
            return title ? (
              <Link key={id} to={taskHref(projectId, id)} className="flex justify-between gap-3 hover:text-accent">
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
    </section>
  );
}
