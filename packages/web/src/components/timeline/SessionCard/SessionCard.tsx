import type { TimelineLane, TimelineSession } from '@awm/shared';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import { ModelChip } from '@/components/common/ModelChip';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Dot } from '@/components/ui/Dot';
import { Tip } from '@/components/ui/Tooltip';
import {
  LANE_STATE_WORD,
  type LaneState,
  laneState,
  type SessionTaskNote,
  sessionDurationMs,
  sessionTaskNotes,
  sessionTitle,
  type Win,
} from '@/lib/activity/timeline';
import type { DotTone } from '@/lib/common/tones';
import { countLabel, formatDuration, formatWindowTime, timeAgo } from '@/lib/format';
import { taskPath } from '@/lib/nav/hrefs';
import { cn } from '@/lib/utils';

const NOTE_CLASSES: Record<SessionTaskNote['tone'], string> = {
  green: 'text-green-deep',
  amber: 'text-amber-text',
  purple: 'text-purple-text',
};

const STATE_DOT: Record<LaneState, DotTone> = {
  live: 'live',
  idle: 'idle-attention',
  stale: 'stale',
  ui: 'neutral',
  waiting: 'waiting',
};
const STATE_TEXT: Record<LaneState, string> = {
  live: 'text-green-deep',
  idle: 'text-amber-text',
  stale: 'text-red-text',
  ui: 'text-muted',
  waiting: 'text-purple-text',
};

/** Compact token count: `41k tok`, `1.2M tok`, `830 tok`. */
function tokensLabel(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M tok`;
  if (n >= 1000) return `${Math.round(n / 1000)}k tok`;
  return `${n} tok`;
}

/**
 * The session's "last call": the agent's `lastSeenAt` while the session is still open, else the session's last
 * write (`end`), so a past session never shows the agent's later activity. None for the UI lane (no agent).
 */
export function lastCallAt(lane: TimelineLane, session: TimelineSession): string | null {
  if (lane.agentId === null) return null;
  return session.open ? (lane.lastSeenAt ?? session.end) : session.end;
}

/**
 * "Selected session" card beside the chart (280px on sm+): lane name with its state word, Data rings (tasks,
 * duration, writes, tokens and model when known, `still running`), the `Session started 09:20, last call 3m ago.`
 * caption and the collapsible "Tasks touched" list (task links with a right-hand note derived from the lane's
 * markers: `marked done`, `marked blocked`, `asked a question`). Without a selection it shows how to pick one.
 */
export function SessionCard({
  lane,
  session,
  win,
  projectId,
  titles,
  pinned,
  onClose,
  model,
  tokens,
  defaultTasksOpen = false,
}: {
  lane: TimelineLane | null;
  session: TimelineSession | null;
  win: Win;
  projectId: string;
  titles: Map<string, string>;
  pinned: boolean;
  onClose: () => void;
  /** The session's model when known (`effort.model` of the timeline data): shown as a `ModelChip`. */
  model?: string | null;
  /** The session's token count when known (input + output tokens of `effort` in the timeline data): shown as `41k tok`. */
  tokens?: number | null;
  /** Start with the "Tasks touched" list open (tests). */
  defaultTasksOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultTasksOpen);
  const listId = useId();
  const cardClass = 'flex w-full flex-col gap-2.5 px-4 py-3.5 sm:w-[280px] sm:shrink-0';
  if (!lane || !session) {
    return (
      <Card as="section" aria-label="Selected session" aria-live="polite" className={cardClass}>
        <span className="text-muted">Hover, focus or tap a bar for its tasks; click to keep the details open.</span>
      </Card>
    );
  }
  const notes = sessionTaskNotes(lane, session, win.nowMs);
  const state = laneState(lane, win.nowMs);
  const started = formatWindowTime(Date.parse(session.start), win);
  const lastCall = lastCallAt(lane, session);
  const ago = lastCall ? timeAgo(lastCall, win.nowMs) : '';
  const caption = `Session started ${started}${ago ? `, last call ${ago}` : ''}.`;
  const title = sessionTitle(lane.name, session, win);
  return (
    <Card as="section" aria-label="Selected session" aria-live="polite" className={cardClass}>
      <div className="flex items-center justify-between gap-3">
        <Tip content={title}>
          <span className="min-w-0 truncate text-[13px] font-bold">{lane.name}</span>
        </Tip>
        <span className={cn('flex shrink-0 items-center gap-1.5 text-xs font-semibold', STATE_TEXT[state])}>
          <Dot tone={STATE_DOT[state]} />
          {LANE_STATE_WORD[state]}
        </span>
      </div>
      <span className="flex flex-wrap items-center gap-1.5" data-session-chips="">
        <Badge mono ring>
          {countLabel(session.taskIds.length, 'task')}
        </Badge>
        <Badge mono ring>
          {formatDuration(sessionDurationMs(session, win.nowMs))}
        </Badge>
        <Badge mono ring>
          {countLabel(session.eventCount, 'write')}
        </Badge>
        {tokens != null && (
          <Badge mono ring>
            {tokensLabel(tokens)}
          </Badge>
        )}
        {model && <ModelChip model={model} />}
        {session.open && <span className="text-xs text-muted">still running</span>}
      </span>
      <Tip content={title}>
        <p className="text-xs text-muted">{caption}</p>
      </Tip>
      <div className="flex items-center justify-between gap-3">
        <button
          type="button"
          className="flex items-center gap-1 text-xs font-semibold hover:text-accent"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen((o) => !o)}
        >
          <span aria-hidden="true">{open ? '▾' : '▸'}</span>
          Tasks touched ({session.taskIds.length})
        </button>
        {pinned && (
          <Button variant="link" onClick={onClose} aria-label="Close session details">
            Close
          </Button>
        )}
      </div>
      {open && (
        <div id={listId} className="flex min-w-0 flex-col gap-1.5">
          {session.taskIds.length === 0 && (
            <span className="text-muted">No task touched (registration, notes, messages).</span>
          )}
          {session.taskIds.map((id) => {
            const taskTitle = titles.get(id);
            const note = notes.get(id);
            const right = note && (
              <span className={cn('shrink-0 text-[13px]', NOTE_CLASSES[note.tone])}>{note.text}</span>
            );
            return taskTitle ? (
              <Link key={id} to={taskPath(projectId, id)} className="flex justify-between gap-3 hover:text-accent">
                <span className="min-w-0 truncate">{taskTitle}</span>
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
