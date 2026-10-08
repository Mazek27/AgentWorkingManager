import { Link } from 'react-router';
import type { QuestionWithProject } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { QuestionListRow } from '@/components/inbox/QuestionListRow';
import { MutationError } from '@/components/common/MutationError';
import { ShortcutsFooter } from '@/components/common/ShortcutsFooter';
import type { AgentState } from '@/lib/agents';
import { INBOX_SHORTCUTS } from '@/lib/shortcuts';

export type InboxTab = 'open' | 'answered';

/**
 * Left pane of the Inbox: title, Open / Answered segmented control, the optional project filter line, the rows
 * and (on the Open tab) the shortcuts footer.
 */
export function QuestionList({
  tab,
  onTab,
  openCount,
  questions,
  selectedId,
  hrefOf,
  taskTitleOf,
  askerStateOf,
  now,
  isPending,
  error,
  filter,
}: {
  tab: InboxTab;
  onTab: (tab: InboxTab) => void;
  openCount: number;
  questions: readonly QuestionWithProject[];
  selectedId: string | null;
  hrefOf: (id: string) => string;
  taskTitleOf: (q: QuestionWithProject) => string | null;
  askerStateOf: (q: QuestionWithProject) => AgentState | null;
  now: number;
  isPending: boolean;
  error: Error | null;
  /** `?project=` pre-filter: the project's name and the link that clears it. */
  filter?: { name: string; clearHref: string };
}) {
  const options = [
    { id: 'open' as const, label: `Open · ${openCount}` },
    { id: 'answered' as const, label: 'Answered' },
  ];
  return (
    <section aria-label="Questions" className="flex min-w-0 flex-[1_1_360px] flex-col border-line md:border-r">
      <header className="flex flex-col gap-3 px-5 pb-3 pt-6">
        <h1 className="text-2xl font-bold tracking-[-0.01em]">Inbox</h1>
        <SegmentedControl options={options} value={tab} onChange={onTab} aria-label="Question state" className="self-start" />
        {filter && (
          <p className="text-xs text-muted">
            Only {filter.name} ·{' '}
            <Link to={filter.clearHref} replace className="text-accent-text hover:underline">
              Show all projects
            </Link>
          </p>
        )}
      </header>
      {isPending && questions.length === 0 && (
        <div className="px-5">
          <Loading />
        </div>
      )}
      <MutationError error={error} className="px-5 py-3" />
      {!isPending && !error && questions.length === 0 && (
        <p className="px-5 py-3 text-sm text-muted">{tab === 'open' ? 'No open questions.' : 'No answered questions yet.'}</p>
      )}
      {questions.length > 0 && (
        <div>
          {questions.map((q) => (
            <QuestionListRow
              key={q.id}
              question={q}
              href={hrefOf(q.id)}
              selected={q.id === selectedId}
              taskTitle={taskTitleOf(q)}
              askerState={tab === 'open' ? askerStateOf(q) : null}
              now={now}
            />
          ))}
        </div>
      )}
      {tab === 'open' && <ShortcutsFooter shortcuts={INBOX_SHORTCUTS} variant="text" className="mt-auto px-5 py-3.5" />}
    </section>
  );
}
