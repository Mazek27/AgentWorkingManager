import type { WaitingItem } from '@awm/shared';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { QuestionWithProject } from '@/api/queries';
import { QuestionIcon } from '@/components/common/BadgeIcons';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { OwnerTaskRow } from '@/components/inbox/OwnerTaskRow';
import { QuestionListRow } from '@/components/inbox/QuestionListRow';
import { Badge } from '@/components/ui/Badge';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import type { AgentState } from '@/lib/agents/agents';
import { countLabel } from '@/lib/format';
import { needInputText } from '@/lib/inbox/quickAnswers';

export type InboxTab = 'open' | 'answered' | 'provisional' | 'review' | 'decisions';

const AUDIENCE_OPTIONS: Array<{ id: 'all' | 'me'; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'me', label: 'For me' },
];

/**
 * Left pane of the Inbox: title, Open / Answered (/ To review) segmented control, the optional project filter line,
 * and the rows. `review` adds the "To review · N" tab (CONTRACT "Review gate")
 * whose rows (`review.body`) replace the question rows while it is selected.
 */
export function QuestionList({
  tab,
  onTab,
  openCount,
  provisionalCount = 0,
  questions,
  tasks = [],
  selectedId,
  hrefOf,
  taskOf,
  askerStateOf,
  now,
  isPending,
  error,
  filter,
  audience,
  review,
  notifications,
  needCount,
  decisions,
  renderRow,
}: {
  tab: InboxTab;
  onTab: (tab: InboxTab) => void;
  openCount: number;
  /** Pending provisional decisions: the "Provisional · N" tab, shown while there is one (or it is selected). */
  provisionalCount?: number;
  questions: readonly QuestionWithProject[];
  /** Owner-action tasks (Open tab), interleaved with the questions by age, oldest first. */
  tasks?: readonly WaitingItem[];
  selectedId: string | null;
  hrefOf: (id: string) => string;
  taskOf: (q: QuestionWithProject) => { key?: string | null; title: string } | null;
  askerStateOf: (q: QuestionWithProject) => AgentState | null;
  now: number;
  isPending: boolean;
  error: Error | null;
  /** `?project=` pre-filter: the project's name and the link that clears it. */
  filter?: { name: string; clearHref: string };
  /** All / For me (CONTRACT "Users"): shown to a signed-in user; for me = addressed to them or to anyone. */
  audience?: { forMe: boolean; onChange: (forMe: boolean) => void };
  /** The "To review" tab: tasks waiting for the human's review and their rows. */
  review?: { count: number; body: ReactNode };
  /** Unread notifications of a signed-in user (the caption `N waiting · M notifications`); omitted for anonymous viewers. */
  notifications?: number;
  /** Everything waiting on the human (open questions + pending decisions): the `aria-live` header text. */
  needCount?: number;
  /** The "Decisions · N" tab: pending ADR proposals and their rows (they replace the question rows while selected). */
  decisions?: { count: number; body: ReactNode };
  /** Renders a question row (the page wires the inline answer / fold state); default is a plain row. */
  renderRow?: (q: QuestionWithProject) => ReactNode;
}) {
  const options: Array<{ id: InboxTab; label: string }> = [
    { id: 'open', label: `Open · ${openCount}` },
    ...(decisions ? [{ id: 'decisions' as const, label: `Decisions · ${decisions.count}` }] : []),
    ...(provisionalCount > 0 || tab === 'provisional'
      ? [{ id: 'provisional' as const, label: `Provisional · ${provisionalCount}` }]
      : []),
    { id: 'answered', label: 'Answered' },
    ...(review ? [{ id: 'review' as const, label: `To review · ${review.count}` }] : []),
  ];
  const extra = tab === 'review' ? review?.body : tab === 'decisions' ? decisions?.body : undefined;
  const reviewing = extra !== undefined;
  const row = (q: QuestionWithProject) =>
    renderRow ? (
      renderRow(q)
    ) : (
      <QuestionListRow
        key={q.id}
        question={q}
        href={hrefOf(q.id)}
        selected={q.id === selectedId}
        task={taskOf(q)}
        askerState={tab === 'open' ? askerStateOf(q) : null}
        now={now}
      />
    );
  const rows = questions.map((q) => ({ since: q.createdAt, node: row(q) }));
  if (tasks.length > 0) {
    rows.push(...tasks.map((t) => ({ since: t.since, node: <OwnerTaskRow key={t.id} item={t} now={now} /> })));
    rows.sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
  }
  return (
    <section
      aria-label="Questions"
      className="flex min-w-0 shrink-0 basis-full flex-col border-line md:w-[420px] md:basis-auto md:border-r"
    >
      <header className="flex flex-col gap-3 px-5 pb-3.5 pt-5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h1 className="text-2xl font-bold tracking-[-0.01em]">Inbox</h1>
          <Badge tone="purple" semantic icon={<QuestionIcon />} aria-label={`${openCount} open`}>
            {openCount}
          </Badge>
          <span className="text-xs text-muted">
            {needCount !== undefined && (
              <>
                <span role="status" aria-live="polite" className="font-semibold text-fg-body">
                  {needInputText(needCount)}
                </span>
                {' · '}
              </>
            )}
            {openCount} waiting
            {notifications !== undefined && ` · ${countLabel(notifications, 'notification')}`}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <SegmentedControl options={options} value={tab} onChange={onTab} aria-label="Question state" />
          {audience && (
            <SegmentedControl
              options={AUDIENCE_OPTIONS}
              value={audience.forMe ? 'me' : 'all'}
              onChange={(v) => audience.onChange(v === 'me')}
              aria-label="Questions for"
            />
          )}
        </div>
        {filter && (
          <p className="text-xs text-muted">
            Only {filter.name} ·{' '}
            <Link to={filter.clearHref} replace className="text-accent-text hover:underline">
              Show all projects
            </Link>
          </p>
        )}
      </header>
      {reviewing && extra}
      {!reviewing && isPending && rows.length === 0 && (
        <div className="px-5">
          <Loading />
        </div>
      )}
      {!reviewing && <MutationError error={error} className="px-5 py-3" />}
      {!reviewing && !isPending && !error && rows.length === 0 && (
        <p className="px-5 py-3 text-sm text-muted">
          {tab === 'open'
            ? 'Nothing waiting on you.'
            : tab === 'provisional'
              ? 'No provisional decisions.'
              : 'No answered questions yet.'}
        </p>
      )}
      {!reviewing && rows.length > 0 && <div>{rows.map((r) => r.node)}</div>}
    </section>
  );
}
