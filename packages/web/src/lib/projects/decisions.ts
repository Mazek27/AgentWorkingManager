/** Pure helpers of the decision log UI (Notes tab "Decisions", task page "Decisions from this task"). */
import { type Decision, type DecisionStatus, type DecisionVoter, decisionLabel, decisionLine } from '@awm/shared';
import type { BadgeTone } from '@/lib/common/tones';

/** Status chip tone: proposals wait for the human (amber), accepted ones are binding (green). */
export const DECISION_STATUS_TONE: Record<DecisionStatus, BadgeTone> = {
  proposed: 'amber',
  accepted: 'green',
  rejected: 'red',
  superseded: 'neutral',
};

/** Filter of the Decisions card: `closed` = rejected or superseded. */
export type DecisionFilter = 'all' | 'proposed' | 'accepted' | 'closed';

export const DECISION_FILTERS: ReadonlyArray<{ id: DecisionFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'proposed', label: 'Proposed' },
  { id: 'accepted', label: 'Accepted' },
  { id: 'closed', label: 'Rejected / superseded' },
];

export function matchesDecisionFilter(d: Pick<Decision, 'status'>, filter: DecisionFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'closed') return d.status === 'rejected' || d.status === 'superseded';
  return d.status === filter;
}

/** The decisions of one filter, newest (highest number) first. */
export function visibleDecisions(decisions: readonly Decision[], filter: DecisionFilter): Decision[] {
  return decisions.filter((d) => matchesDecisionFilter(d, filter)).sort((a, b) => b.number - a.number);
}

/** Per-filter counts for the segmented control labels. */
export function decisionFilterCounts(decisions: readonly Pick<Decision, 'status'>[]): Record<DecisionFilter, number> {
  const counts: Record<DecisionFilter, number> = { all: 0, proposed: 0, accepted: 0, closed: 0 };
  for (const d of decisions) {
    for (const f of DECISION_FILTERS) if (matchesDecisionFilter(d, f.id)) counts[f.id] += 1;
  }
  return counts;
}

/** Element id of a decision row (`#adr-3` anchors on the Notes tab). */
export const decisionAnchor = (number: number): string => `adr-${number}`;

/** `ADR-3 "Use SQLite"`. */
export const decisionRef = (d: Pick<Decision, 'number' | 'title'>): string => `${decisionLabel(d.number)} "${d.title}"`;

/** Supersession line of a row: `supersedes ADR-2` and / or `superseded by ADR-5`; '' for neither. */
export function supersessionText(d: Pick<Decision, 'supersedesNumber' | 'supersededByNumber' | 'status'>): string {
  const parts: string[] = [];
  if (d.supersedesNumber !== null) {
    const verb =
      d.status === 'accepted' || d.status === 'superseded'
        ? 'supersedes'
        : d.status === 'rejected'
          ? 'proposed to supersede'
          : 'would supersede';
    parts.push(`${verb} ${decisionLabel(d.supersedesNumber)}`);
  }
  if (d.supersededByNumber !== null) parts.push(`superseded by ${decisionLabel(d.supersededByNumber)}`);
  return parts.join(' · ');
}

/** Body of the Accept confirmation (names the decision it supersedes, if any). */
export function acceptText(d: Pick<Decision, 'number' | 'title' | 'supersedesNumber'>): string {
  const replaces =
    d.supersedesNumber !== null ? ` It replaces ${decisionLabel(d.supersedesNumber)}, which becomes superseded.` : '';
  return `Accept ${decisionRef(d)}?${replaces} Agents follow accepted decisions from their next registration.`;
}

/** Body of the Reject confirmation. */
export function rejectText(d: Pick<Decision, 'number' | 'title'>): string {
  return `Reject ${decisionRef(d)}? A rejected decision stays in the log but never reaches the agents; record a new one to decide differently.`;
}

/**
 * The lines `register_agent` takes from the accepted decisions (`decisionLine`), newest (highest number) first:
 * the input of `shortenNotesAndDecisions`, which the notes hints use to show the shared 1,500-char budget.
 */
export function acceptedDecisionLines(
  decisions: readonly Pick<Decision, 'number' | 'title' | 'decision' | 'status'>[],
): string[] {
  return decisions
    .filter((d) => d.status === 'accepted')
    .sort((a, b) => b.number - a.number)
    .map((d) => decisionLine(d));
}

/** Vote chip text: `3 / 1` (for / against). */
export const voteChipText = (d: Pick<Decision, 'votes'>): string => `${d.votes.for} / ${d.votes.against}`;

/** Tooltip of the vote chip: `3 for · 1 against`. */
export const voteTip = (d: Pick<Decision, 'votes'>): string => `${d.votes.for} for \u00b7 ${d.votes.against} against`;

/** "vote needed": a proposal the viewer has not voted on yet. */
export const voteNeeded = (d: Pick<Decision, 'status' | 'votes'>): boolean =>
  d.status === 'proposed' && d.votes.mine === null;

/** Vote chip ring: amber when the tally leans against. */
export const voteTone = (d: Pick<Decision, 'votes'>): 'amber' | 'neutral' =>
  d.votes.against > d.votes.for ? 'amber' : 'neutral';

/** Name of a voter in the voters popover: the agent / user name at vote time; the anonymous UI owner (`user` / `ui`) is "You". */
export const voterLabel = (v: Pick<DecisionVoter, 'voterKind' | 'voterId' | 'voterName'>): string =>
  v.voterName ?? (v.voterKind === 'user' && v.voterId === 'ui' ? 'You' : v.voterId);

/** The vote chip shows on proposals and on decided rows that have votes. */
export const showVoteChip = (d: Pick<Decision, 'status' | 'votes'>): boolean =>
  d.status === 'proposed' || d.votes.for + d.votes.against > 0;
