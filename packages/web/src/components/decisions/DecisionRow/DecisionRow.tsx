import { useState } from 'react';
import { Link } from 'react-router';
import { decisionLabel, type Decision } from '@awm/shared';
import { CheckIcon } from '@/components/common/BadgeIcons';
import { MarkdownText } from '@/components/common/MarkdownText';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { DECISION_STATUS_TONE, decisionAnchor, supersessionText } from '@/lib/projects/decisions';
import { taskPath } from '@/lib/nav/hrefs';
import type { DotTone } from '@/lib/common/tones';

export interface DecisionRowActions {
  onAccept: () => void;
  onReject: () => void;
  onEdit: () => void;
  onSupersede: () => void;
}

const DECISION_STATUS_DOT: Record<Decision['status'], DotTone> = { proposed: 'amber', accepted: 'green', rejected: 'red', superseded: 'neutral' };

const SECTIONS = [
  ['context', 'Context'],
  ['decision', 'Decision'],
  ['consequences', 'Consequences'],
] as const;

/**
 * One decision (ADR): `ADR-n` · title · status chip, the decision text (one line until expanded), author / age /
 * task / supersession, and the human's actions: Accept / Reject on a proposal, Supersede on an accepted decision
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
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1.5 px-4 py-[11px]">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="neutral" mono ring>
              {decisionLabel(d.number)}
            </Badge>
            <button
              type="button"
              className="min-w-0 text-left font-semibold text-fg hover:underline"
              aria-expanded={open}
              aria-controls={open ? bodyId : undefined}
              onClick={() => setOpen((v) => !v)}
            >
              {d.title}
            </button>
            <Badge
              tone={DECISION_STATUS_TONE[d.status]}
              semantic
              icon={d.status === 'accepted' ? <CheckIcon /> : undefined}
              dot={d.status === 'accepted' ? undefined : DECISION_STATUS_DOT[d.status]}
              className={d.status === 'superseded' ? 'text-muted' : undefined}
            >
              {d.status}
            </Badge>
          </div>
          {!open && <p className="mt-0.5 truncate text-[13px] text-fg-body">{d.decision.replace(/\s+/g, ' ')}</p>}
          <p className="mt-0.5 text-xs text-muted">
            {d.agentName ?? d.userName ?? 'You'} · <RelativeTime iso={d.createdAt} now={now} />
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
                <Link to={taskPath(d.projectId, d.taskId)} className="text-accent-text underline-offset-2 hover:underline">
                  {d.taskTitle ?? 'a task'}
                </Link>
              </>
            )}
          </p>
        </div>
        {!readOnly && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {d.status === 'proposed' && (
              <>
                <Tip content={d.supersedesNumber !== null ? `Accept; ${decisionLabel(d.supersedesNumber)} becomes superseded` : 'Accept: agents follow it from now on'}>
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
        <div id={bodyId} className="flex flex-col gap-3 border-t border-divider px-4 py-3">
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
