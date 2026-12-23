import { type Decision, type DecisionVote, decisionLabel } from '@awm/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { CheckIcon, QuestionIcon } from '@/components/common/BadgeIcons';
import { MarkdownText } from '@/components/common/MarkdownText';
import { RelativeTime } from '@/components/common/RelativeTime';
import { DecisionVotersPopover } from '@/components/decisions/DecisionVotersPopover';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import type { DotTone } from '@/lib/common/tones';
import { taskPath } from '@/lib/nav/hrefs';
import {
  DECISION_STATUS_TONE,
  decisionAnchor,
  showVoteChip,
  supersessionText,
  voteNeeded,
} from '@/lib/projects/decisions';
import { grantState } from '@/lib/projects/grants';

export interface DecisionRowActions {
  onAccept: () => void;
  onReject: () => void;
  onEdit: () => void;
  onSupersede: () => void;
  /** Cast / change the viewer's vote, or `null` to withdraw it. */
  onVote: (vote: DecisionVote | null) => void;
}

const DECISION_STATUS_DOT: Record<Decision['status'], DotTone> = {
  proposed: 'amber',
  accepted: 'green',
  rejected: 'red',
  superseded: 'neutral',
};

const SECTIONS = [
  ['context', 'Context'],
  ['decision', 'Decision'],
  ['consequences', 'Consequences'],
] as const;

/**
 * One decision (ADR): `ADR-n` · title with a "proposed by <name> · age / decided / supersession / task" caption · status chip, and the human's actions: Accept / Reject on a proposal, Supersede on an accepted decision
 * (which is locked: no Edit, a "supersede to change" hint instead), Edit on the others. Expanded, it renders context, decision and consequences as Markdown. `id="adr-<n>"` is the anchor of
 * the Notes tab.
 */
export function DecisionRow({
  decision: d,
  now,
  showTask = true,
  readOnly = false,
  actions,
}: {
  decision: Decision;
  now: number;
  /** Link the task the decision came from (off on that task's own page). */
  showTask?: boolean;
  readOnly?: boolean;
  actions: DecisionRowActions;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = `${decisionAnchor(d.number)}-body`;
  const supersession = supersessionText(d);

  return (
    <li id={decisionAnchor(d.number)} className="scroll-mt-5">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 py-2.5 text-[13px]">
        <Badge tone="neutral" mono ring>
          {decisionLabel(d.number)}
        </Badge>
        <div className="min-w-0 flex-1 basis-48">
          <button
            type="button"
            className="min-w-0 text-left font-semibold text-fg hover:underline"
            aria-expanded={open}
            aria-controls={open ? bodyId : undefined}
            onClick={() => setOpen((v) => !v)}
          >
            {d.title}
          </button>
          <p className="mt-0.5 text-xs text-muted">
            proposed by {d.agentName ?? d.userName ?? 'You'} · <RelativeTime iso={d.createdAt} now={now} />
            {d.decidedAt && d.status !== 'proposed' && (
              <>
                {' '}
                · decided <RelativeTime iso={d.decidedAt} now={now} />
              </>
            )}
            {supersession && ` · ${supersession}`}
            {showTask && d.taskId && (
              <>
                {' '}
                · from{' '}
                <Link
                  to={taskPath(d.projectId, d.taskId)}
                  className="text-accent-text underline-offset-2 hover:underline"
                >
                  {d.taskTitle ?? 'a task'}
                </Link>
              </>
            )}
          </p>
        </div>
        {d.grant && (
          <Badge tone="neutral">
            {d.status === 'accepted' && d.grant.live ? 'grant' : `grant: ${grantState(d.grant, d.status, now).label}`}
          </Badge>
        )}
        {voteNeeded(d) && !readOnly && (
          <Badge tone="amber" semantic icon={<QuestionIcon />}>
            vote needed
          </Badge>
        )}
        <Badge
          tone={DECISION_STATUS_TONE[d.status]}
          semantic
          icon={d.status === 'accepted' ? <CheckIcon /> : undefined}
          dot={d.status === 'accepted' ? undefined : DECISION_STATUS_DOT[d.status]}
          className={d.status === 'superseded' ? 'text-muted' : undefined}
        >
          {d.status}
        </Badge>
        {showVoteChip(d) && <DecisionVotersPopover decision={d} now={now} />}
        {!readOnly && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {d.status === 'proposed' && (
              <>
                {(['for', 'against'] as const).map((v) => (
                  <Button
                    key={v}
                    variant="ghost"
                    size="xs"
                    tone={v === 'for' ? 'green' : 'red'}
                    aria-pressed={d.votes.mine === v}
                    onClick={() => actions.onVote(d.votes.mine === v ? null : v)}
                  >
                    {v === 'for' ? 'For' : 'Against'}
                  </Button>
                ))}
                <Tip
                  content={
                    d.supersedesNumber !== null
                      ? `Accept; ${decisionLabel(d.supersedesNumber)} becomes superseded`
                      : 'Accept: agents follow it from now on'
                  }
                >
                  <Button size="xs" onClick={actions.onAccept}>
                    Accept
                  </Button>
                </Tip>
                <Button size="xs" variant="danger" onClick={actions.onReject}>
                  Reject
                </Button>
              </>
            )}
            {d.status === 'accepted' && (
              <Tip content="Record a decision that replaces this one">
                <Button size="xs" onClick={actions.onSupersede}>
                  Supersede
                </Button>
              </Tip>
            )}
            {d.status === 'accepted' ? (
              <span className="text-xs text-muted">Locked: supersede to change</span>
            ) : (
              <Button variant="link" className="text-xs" onClick={actions.onEdit}>
                Edit
              </Button>
            )}
          </div>
        )}
      </div>
      {open && (
        <div id={bodyId} className="flex flex-col gap-3 border-t border-divider py-3">
          {SECTIONS.map(([key, label]) => {
            const text = d[key];
            if (!text) return null;
            return (
              <div key={key}>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">{label}</h3>
                <MarkdownText source={text} className="text-[14px] leading-[1.55] text-prose" />
              </div>
            );
          })}
        </div>
      )}
    </li>
  );
}
