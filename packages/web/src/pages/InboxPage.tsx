import { useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { useAgents, useOverview, useProjects, useQuestionsAcross, type QuestionWithProject } from '../api/queries';
import { EmptyState } from '../components/EmptyState';
import { QuestionDetail } from '../components/inbox/QuestionDetail';
import { QuestionList, type InboxTab } from '../components/inbox/QuestionList';
import { useHotkeys } from '../hooks/useHotkeys';
import { useTick } from '../hooks/useTick';
import { selectNext, sortQuestions } from '../lib/inbox';
import { inboxCount } from '../lib/nav';
import { isInteractiveTarget } from '../lib/shortcuts';
import { agentState } from '@/lib/agents';
import { taskPath } from '@/lib/hrefs';

/**
 * `/inbox`: the two-pane question inbox across projects. URL state: `?question=<id>` (selected row, also the deep
 * link), `?project=<id>` (pre-filter), `?tab=answered`. j / k walk the rows, o / Enter open the task; digits and
 * Ctrl+Enter live in `QuestionDetail`.
 */
export function InboxPage() {
  const [params, setParams] = useSearchParams();
  const tab: InboxTab = params.get('tab') === 'answered' ? 'answered' : 'open';
  const projectFilter = params.get('project');
  const requested = params.get('question');
  const questions = useQuestionsAcross(tab);
  const projects = useProjects();
  const overview = useOverview();
  const agents = useAgents();
  const now = useTick();
  const navigate = useNavigate();

  const list = useMemo(() => {
    const sorted = tab === 'answered' ? sortQuestions(questions.data, 'answeredAt') : questions.data;
    return projectFilter ? sorted.filter((q) => q.projectId === projectFilter) : sorted;
  }, [questions.data, tab, projectFilter]);
  const selected = list.find((q) => q.id === requested) ?? list[0];

  const taskById = useMemo(() => new Map((overview.data?.tasks ?? []).map((t) => [t.id, t])), [overview.data]);
  const agentById = useMemo(() => new Map((agents.data ?? []).map((a) => [a.id, a])), [agents.data]);
  const askerOf = (q: QuestionWithProject) => (q.askedByAgentId ? agentById.get(q.askedByAgentId) : undefined);

  const withParams = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) next.delete(k);
      else next.set(k, v);
    }
    return next;
  };
  const hrefOf = (id: string) => `/inbox?${withParams({ question: id })}`;
  const select = (id: string | null) => setParams(withParams({ question: id }), { replace: true });
  const setTab = (t: InboxTab) => setParams(withParams({ tab: t === 'open' ? null : t, question: null }), { replace: true });
  /** Skip / after answering: the next row, or none when this was the only one. */
  const advance = () => {
    const next = selectNext(list, selected?.id);
    select(next === selected?.id ? null : next);
  };

  const allProjects = projects.data ?? [];
  const openCount = inboxCount(projectFilter ? allProjects.filter((p) => p.id === projectFilter) : allProjects);
  const filterName = projectFilter ? (allProjects.find((p) => p.id === projectFilter)?.name ?? projectFilter) : null;

  const openSelected = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && isInteractiveTarget(e.target)) return false;
    if (!selected) return false;
    navigate(taskPath(selected.projectId, selected.taskId, { focusQuestion: true }));
  };
  const step = (dir: 1 | -1) => () => {
    const next = selectNext(list, selected?.id, dir);
    if (next === null) return false;
    select(next);
  };
  useHotkeys({ j: step(1), k: step(-1), o: openSelected, Enter: openSelected });

  return (
    <div className="-mx-4 -my-5 flex flex-wrap md:-mx-7 md:-my-6 md:min-h-screen">
      <QuestionList
        tab={tab}
        onTab={setTab}
        openCount={openCount}
        questions={list}
        selectedId={selected?.id ?? null}
        hrefOf={hrefOf}
        taskTitleOf={(q) => taskById.get(q.taskId)?.title ?? null}
        askerStateOf={(q) => {
          const a = askerOf(q);
          return a ? agentState(a, now) : null;
        }}
        now={now}
        isPending={questions.isPending}
        error={questions.error}
        filter={filterName ? { name: filterName, clearHref: `/inbox?${withParams({ project: null, question: null })}` } : undefined}
      />
      {selected ? (
        <QuestionDetail
          key={selected.id}
          question={selected}
          asker={askerOf(selected)}
          taskHint={taskById.get(selected.taskId)}
          now={now}
          onResolved={advance}
          onSkip={advance}
        />
      ) : (
        <section aria-label="Selected question" className="flex min-w-0 flex-[2_1_520px] flex-col px-5 py-6 md:px-8 md:py-7">
          {!questions.isPending && !questions.error && (
            <div className="w-full max-w-[720px]">
              <EmptyState
                title={tab === 'open' ? 'Nothing waiting for you' : 'No answered questions yet'}
                description={
                  tab === 'open'
                    ? 'Questions agents ask with ask_human land here; answering lets the agent resume.'
                    : 'Answered questions stay here for reference once you reply to one.'
                }
              />
            </div>
          )}
        </section>
      )}
    </div>
  );
}
