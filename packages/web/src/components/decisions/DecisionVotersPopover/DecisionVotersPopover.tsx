import type { Decision } from '@awm/shared';
import { useState } from 'react';
import { useDecisionVoters } from '@/api/queries';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import { Tip } from '@/components/ui/Tooltip';
import { voteChipText, voterLabel, voteTip, voteTone } from '@/lib/projects/decisions';

/**
 * The `for / against` Data chip of a decision row as a popover trigger: open, it lists who voted (agents and users,
 * oldest vote first) from `GET /api/decisions/:id/votes`. The list is fetched only while the popover is open and
 * refreshes with `decision.changed` (its query key sits under the project's decisions prefix).
 */
export function DecisionVotersPopover({
  decision: d,
  now,
}: {
  decision: Pick<Decision, 'id' | 'projectId' | 'votes'>;
  now: number;
}) {
  const [open, setOpen] = useState(false);
  const tip = voteTip(d);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tip content={tip}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            aria-label={`Show voters: ${tip}`}
          >
            <Badge tone={voteTone(d)} mono ring className="cursor-pointer hover:bg-bg">
              {voteChipText(d)}
            </Badge>
          </button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent align="end" className="w-64 p-2" aria-label="Voters">
        {open && <DecisionVoterList decision={d} now={now} />}
      </PopoverContent>
    </Popover>
  );
}

/** Body of the voters popover: one row per voter (name, For / Against chip, when). Exported for tests. */
export function DecisionVoterList({
  decision: d,
  now,
}: {
  decision: Pick<Decision, 'id' | 'projectId' | 'votes'>;
  now: number;
}) {
  const total = d.votes.for + d.votes.against;
  const voters = useDecisionVoters(d.projectId, d.id, total > 0);
  return (
    <div className="flex flex-col gap-1.5">
      <Eyebrow className="px-1">Votes · {voteTip(d)}</Eyebrow>
      {total === 0 ? (
        <p className="px-1 py-0.5 text-xs text-muted">No votes yet</p>
      ) : voters.isError ? (
        <p className="px-1 py-0.5 text-xs text-red-text">Could not load the voters</p>
      ) : !voters.data ? (
        <p className="px-1 py-0.5 text-xs text-muted">Loading voters…</p>
      ) : (
        <ul className="flex flex-col">
          {voters.data.map((v) => (
            <li key={`${v.voterKind}:${v.voterId}`} className="flex items-center gap-2 rounded px-1 py-1 text-[13px]">
              <span className="min-w-0 flex-1 truncate text-fg">{voterLabel(v)}</span>
              <Badge tone={v.vote === 'for' ? 'green' : 'red'} semantic>
                {v.vote === 'for' ? 'for' : 'against'}
              </Badge>
              <span className="shrink-0 text-xs text-muted">
                <RelativeTime iso={v.updatedAt} now={now} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
