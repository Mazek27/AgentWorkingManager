import { useMemo } from 'react';
import { useSearchParams } from 'react-router';
import {
  type QuestionWithProject,
  useAgents,
  useMe,
  useOverviewSummary,
  useProjects,
  useQuestionsAcross,
} from '@/api/queries';
import { useUnreadNotificationCount } from '@/api/queries/notifications';
import { EmptyState } from '@/components/common/EmptyState';
import { GhostedChat } from '@/components/common/illustrations';
import { AgentTaskList } from '@/components/inbox/AgentTaskList';
import { QuestionDetail } from '@/components/inbox/QuestionDetail';
import { type InboxTab, QuestionList } from '@/components/inbox/QuestionList';
import { ReviewDetail } from '@/components/inbox/ReviewDetail';
import { ReviewTaskRow } from '@/components/inbox/ReviewTaskRow';
import { NotificationFeed } from '@/components/notifications/NotificationFeed';
import { Counter } from '@/components/ui/Counter';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/Tabs';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import { useTick } from '@/hooks/useTick';
import { agentState } from '@/lib/agents/agents';
import { isForUser } from '@/lib/agents/users';
import { agentInboxAttention, buildAgentTasks, parseAgentTaskFilter } from '@/lib/inbox/agentTasks';
import { selectNext, sortQuestions } from '@/lib/inbox/inbox';
import { inboxCount } from '@/lib/nav/nav';

/**
 * `/inbox`: the two-pane question inbox across projects. URL state: `?question=<id>` (selected row, also the deep
 * link), `?project=<id>` (pre-filter), `?for=me` (only questions for the signed-in user: to them or to anyone), `?tab=answered`, `?tab=review&task=<id>` (the "To review" tab: tasks in
 * `in_review` from the overview, shown while any project has the review gate or a task is in review; CONTRACT
 * "Review gate").
 */
export function InboxPage() {
  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab');
  const tab: InboxTab = tabParam === 'answered' ? 'answered' : tabParam === 'review' ? 'review' : 'open';
  const projectFilter = params.get('project');
  const me = useMe();
  const meId = me.data?.user?.id ?? null;
  const signedIn = meId !== null;
  const forMe = params.get('for') === 'me' && signedIn;
  const [view, setView] = useSearchParamState<'questions' | 'notifications' | 'agents'>(
    'tab',
    (raw) => (raw === 'notifications' || raw === 'agents' ? raw : 'questions'),
    {
      default: 'questions',
    },
  );
  const unreadNotifications = useUnreadNotificationCount();
  const requested = params.get('question');
  const questions = useQuestionsAcross(tab === 'review' ? 'open' : tab);
  const projects = useProjects();
  const overview = useOverviewSummary();
  const agents = useAgents();
  const now = useTick();
  const agentItems = useMemo(
    () => buildAgentTasks(overview.data?.tasks ?? [], overview.data?.agents ?? [], now),
    [overview.data, now],
  );
  const agentAttention = agentInboxAttention(agentItems);

  const list = useMemo(() => {
    const sorted = tab === 'answered' ? sortQuestions(questions.data, 'answeredAt') : questions.data;
    return sorted.filter((q) => (!projectFilter || q.projectId === projectFilter) && (!forMe || isForUser(q, meId)));
  }, [questions.data, tab, projectFilter, forMe, meId]);
  const selected = list.find((q) => q.id === requested) ?? list[0];

  // Status hints for the selected question's task (tasks with open questions are always in the summary); the row
  // titles come with the questions (`taskKey` / `taskTitle`).
  const taskById = useMemo(() => new Map((overview.data?.tasks ?? []).map((t) => [t.id, t])), [overview.data]);
  // Tasks waiting for the human's review, oldest first (they have waited longest).
  const reviewTasks = useMemo(
    () =>
      (overview.data?.tasks ?? [])
        .filter((t) => t.status === 'in_review' && (!projectFilter || t.projectId === projectFilter))
        .sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0)),
    [overview.data, projectFilter],
  );
  const requestedTask = params.get('task');
  const selectedReview = reviewTasks.find((t) => t.id === requestedTask) ?? reviewTasks[0];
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
  const setTab = (t: InboxTab) =>
    setParams(withParams({ tab: t === 'open' ? null : t, question: null, task: null }), { replace: true });
  const reviewHrefOf = (id: string) => `/inbox?${withParams({ task: id })}`;
  /** After an approval / send-back: the next task in review, or none when this was the only one. */
  const advanceReview = () => {
    const i = reviewTasks.findIndex((t) => t.id === selectedReview?.id);
    const next = reviewTasks[i + 1] ?? reviewTasks[i - 1];
    setParams(withParams({ task: next?.id ?? null }), { replace: true });
  };
  /** Skip / after answering: the next row, or none when this was the only one. */
  const advance = () => {
    const next = selectNext(list, selected?.id);
    select(next === selected?.id ? null : next);
  };

  const allProjects = projects.data ?? [];
  const openCount = inboxCount(projectFilter ? allProjects.filter((p) => p.id === projectFilter) : allProjects);
  const filterName = projectFilter ? (allProjects.find((p) => p.id === projectFilter)?.name ?? projectFilter) : null;

  const allowReview = reviewTasks.length > 0 || tab === 'review' || allProjects.some((p) => p.reviewRequired === true);

  const questionsView = (
    <div
      className={signedIn ? 'flex flex-1 flex-wrap' : '-mx-4 -my-5 flex flex-wrap md:-mx-7 md:-my-6 md:min-h-screen'}
    >
      <QuestionList
        tab={tab}
        onTab={setTab}
        openCount={openCount}
        questions={list}
        selectedId={selected?.id ?? null}
        hrefOf={hrefOf}
        taskOf={(q) => (q.taskTitle ? { key: q.taskKey, title: q.taskTitle } : null)}
        askerStateOf={(q) => {
          const a = askerOf(q);
          return a ? agentState(a, now) : null;
        }}
        now={now}
        isPending={questions.isPending}
        error={questions.error}
        filter={
          filterName
            ? { name: filterName, clearHref: `/inbox?${withParams({ project: null, question: null })}` }
            : undefined
        }
        notifications={signedIn ? unreadNotifications : undefined}
        audience={
          meId !== null && tab !== 'review'
            ? {
                forMe,
                onChange: (on) => setParams(withParams({ for: on ? 'me' : null, question: null }), { replace: true }),
              }
            : undefined
        }
        review={
          allowReview
            ? {
                count: reviewTasks.length,
                body:
                  reviewTasks.length === 0 ? (
                    <p className="px-5 py-3 text-sm text-muted">
                      {overview.isPending ? 'Loading…' : 'No tasks waiting for review.'}
                    </p>
                  ) : (
                    <div>
                      {reviewTasks.map((t) => (
                        <ReviewTaskRow
                          key={t.id}
                          task={t}
                          href={reviewHrefOf(t.id)}
                          selected={t.id === selectedReview?.id}
                          now={now}
                          agentState={(() => {
                            const a = t.assignedAgent ? agentById.get(t.assignedAgent.id) : undefined;
                            return a ? agentState(a, now) : null;
                          })()}
                        />
                      ))}
                    </div>
                  ),
              }
            : undefined
        }
      />
      {tab === 'review' ? (
        selectedReview ? (
          <ReviewDetail
            key={selectedReview.id}
            taskId={selectedReview.id}
            projectId={selectedReview.projectId}
            onResolved={advanceReview}
          />
        ) : (
          <section
            aria-label="Selected task in review"
            className="flex min-w-0 flex-[2_1_520px] flex-col px-5 py-6 md:px-8 md:py-7"
          >
            <div className="w-full max-w-[640px]">
              <EmptyState
                title="Nothing to review"
                description="Tasks that agents finish with In review (projects with the review gate) land here; approve them or send them back."
              />
            </div>
          </section>
        )
      ) : selected ? (
        <QuestionDetail
          key={selected.id}
          question={selected}
          asker={askerOf(selected)}
          taskHint={taskById.get(selected.taskId) ?? (selected.taskTitle ? { title: selected.taskTitle } : undefined)}
          now={now}
          onResolved={advance}
          onSkip={advance}
        />
      ) : (
        <section
          aria-label="Selected question"
          className="flex min-w-0 flex-[2_1_520px] flex-col px-5 py-6 md:px-8 md:py-7"
        >
          {!questions.isPending && !questions.error && (
            <div className="w-full max-w-[640px]">
              <EmptyState
                title={tab === 'open' ? 'Nothing waiting for you' : 'No answered questions yet'}
                illustration={tab === 'open' ? <GhostedChat className="h-auto w-full" /> : undefined}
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

  // Anonymous viewers keep the two-pane question inbox as it was: no tab strip, no notifications.
  if (!signedIn) return questionsView;
  return (
    <div className="-mx-4 -my-5 flex flex-col md:-mx-7 md:-my-6 md:min-h-screen">
      <Tabs
        value={view}
        onValueChange={(v) => setView(v === 'notifications' || v === 'agents' ? v : 'questions')}
        className="px-5 pt-5 md:px-8"
      >
        <TabsList variant="underline" aria-label="Inbox" className="mb-0 border-b border-line">
          <TabsTrigger variant="underline" value="questions">
            Questions
          </TabsTrigger>
          <TabsTrigger variant="underline" value="agents" className="inline-flex items-center gap-2">
            Agents
            {agentAttention > 0 && (
              <>
                {' '}
                <Counter count={agentAttention} tone="purple" />
              </>
            )}
          </TabsTrigger>
          <TabsTrigger variant="underline" value="notifications" className="inline-flex items-center gap-2">
            Notifications
            {unreadNotifications > 0 && (
              <>
                {' '}
                <Counter count={unreadNotifications} />
              </>
            )}
          </TabsTrigger>
        </TabsList>
      </Tabs>
      {view === 'agents' ? (
        <AgentTaskList
          items={agentItems}
          filter={parseAgentTaskFilter(params.get('show'))}
          onFilter={(f) => setParams(withParams({ show: f === 'all' ? null : f }), { replace: true })}
          now={now}
          isPending={overview.isPending}
        />
      ) : view === 'notifications' ? (
        <div className="pt-5">
          <NotificationFeed
            kind={params.get('kind') === 'mentioned' ? 'mentioned' : undefined}
            onKindChange={(k) => setParams(withParams({ kind: k ?? null }), { replace: true })}
          />
        </div>
      ) : (
        questionsView
      )}
    </div>
  );
}
