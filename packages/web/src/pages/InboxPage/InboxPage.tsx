import type { Decision } from '@awm/shared';
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import {
  type QuestionWithProject,
  useAgents,
  useMe,
  useOverviewSummary,
  usePendingDecisions,
  useProjects,
  useQuestionsAcross,
  useWaiting,
} from '@/api/queries';
import { useUnreadNotificationCount } from '@/api/queries/notifications';
import { EmptyState } from '@/components/common/EmptyState';
import { GhostedChat } from '@/components/common/illustrations';
import { AgentTaskList } from '@/components/inbox/AgentTaskList';
import { DecisionDetail } from '@/components/inbox/DecisionDetail';
import { DecisionInboxRow } from '@/components/inbox/DecisionInboxRow';
import { QuestionDetail } from '@/components/inbox/QuestionDetail';
import { type InboxTab, QuestionList } from '@/components/inbox/QuestionList';
import { QuestionListRow } from '@/components/inbox/QuestionListRow';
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
import { nextAfterFold } from '@/lib/inbox/quickAnswers';
import { inboxCount } from '@/lib/nav/nav';
import { readViewPref, writeViewPref } from '@/lib/nav/viewPrefs';

/**
 * `/inbox`: the two-pane question inbox across projects. URL state: `?question=<id>` (selected row, also the deep
 * link), `?project=<id>` (pre-filter), `?for=me` (only questions for the signed-in user: to them or to anyone), `?tab=answered`, `?tab=provisional` (decisions agents took while the owner was away), `?tab=review&task=<id>` (the "To review" tab: tasks in
 * `in_review` from the overview, shown while any project has the review gate or a task is in review; CONTRACT
 * "Review gate").
 */
export function InboxPage() {
  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab');
  const tab: InboxTab =
    tabParam === 'answered' || tabParam === 'provisional'
      ? tabParam
      : tabParam === 'review'
        ? 'review'
        : tabParam === 'decisions'
          ? 'decisions'
          : 'open';
  const projectFilter = params.get('project');
  const me = useMe();
  const meId = me.data?.user?.id ?? null;
  const signedIn = meId !== null;
  // `for=me` and `show` are view settings: the last choice is the default for a bare Inbox URL (a URL param wins).
  const forMe = (params.get('for') ?? readViewPref('inbox', 'for')) === 'me' && signedIn;
  const [agentFilter, setAgentFilter] = useSearchParamState('show', parseAgentTaskFilter, {
    default: 'all',
    persist: 'inbox',
  });
  const [view, setView] = useSearchParamState<'questions' | 'notifications' | 'agents'>(
    'tab',
    (raw) => (raw === 'notifications' || raw === 'agents' ? raw : 'questions'),
    {
      default: 'questions',
    },
  );
  const unreadNotifications = useUnreadNotificationCount();
  const requested = params.get('question');
  // Open questions come from the waiting list (with owner-action tasks); the answered ones have their own list.
  const waiting = useWaiting();
  const answered = useQuestionsAcross('answered', tab === 'answered');
  const openQuestions = useMemo(() => waiting.data.flatMap((i) => (i.question ? [i.question] : [])), [waiting.data]);
  const blocksOf = useMemo(() => new Map(waiting.data.map((i) => [i.taskId, i.blocks])), [waiting.data]);
  const provisional = useQuestionsAcross('provisional');
  const open = { ...waiting, data: openQuestions };
  const questions = tab === 'answered' ? answered : tab === 'provisional' ? provisional : open;
  const ownerTasks =
    tab === 'open'
      ? waiting.data.filter((i) => i.kind !== 'question' && (!projectFilter || i.projectId === projectFilter))
      : [];
  const inView = (q: QuestionWithProject) =>
    (!projectFilter || q.projectId === projectFilter) && (!forMe || isForUser(q, meId));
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
    // Pending provisional decisions have their own tab.
    const sorted =
      tab === 'answered'
        ? sortQuestions(
            questions.data.filter((q) => q.provisional !== 'pending'),
            'answeredAt',
          )
        : questions.data;
    return sorted.filter((q) => (!projectFilter || q.projectId === projectFilter) && (!forMe || isForUser(q, meId)));
  }, [questions.data, tab, projectFilter, forMe, meId]);
  // Rows answered inline stay in the list (check + label, then fold) although the refetch already dropped them.
  const [held, setHeld] = useState<Record<string, { question: QuestionWithProject; label: string }>>({});
  const [heldDecisions, setHeldDecisions] = useState<Record<string, { decision: Decision; label: string }>>({});
  const shown = useMemo(() => {
    if (tab !== 'open') return list;
    const ids = new Set(list.map((q) => q.id));
    const extra = Object.values(held)
      .map((h) => h.question)
      .filter((q) => !ids.has(q.id) && (!projectFilter || q.projectId === projectFilter));
    // Oldest first, like the server's waiting list.
    return extra.length === 0 ? list : sortQuestions([...list, ...extra]).reverse();
  }, [list, held, tab, projectFilter]);
  const selected = shown.find((q) => q.id === requested) ?? shown[0];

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
    setParams(withParams({ tab: t === 'open' ? null : t, question: null, task: null, decision: null }), {
      replace: true,
    });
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
  const projectNameById = new Map(allProjects.map((p) => [p.id, p.name]));
  const pendingDecisions = usePendingDecisions(
    allProjects.filter((p) => !projectFilter || p.id === projectFilter).map((p) => p.id),
  );
  const shownDecisions = useMemo(() => {
    const ids = new Set(pendingDecisions.data.map((d) => d.id));
    const extra = Object.values(heldDecisions)
      .map((h) => h.decision)
      .filter((d) => !ids.has(d.id));
    return [...pendingDecisions.data, ...extra];
  }, [pendingDecisions.data, heldDecisions]);
  const decisionCount = shownDecisions.filter((d) => !heldDecisions[d.id]).length;
  const selectedDecision = shownDecisions.find((d) => d.id === params.get('decision')) ?? shownDecisions[0];
  const decisionHrefOf = (id: string) => `/inbox?${withParams({ decision: id })}`;
  const dropHeldDecision = (id: string) =>
    setHeldDecisions((h) => {
      const { [id]: _gone, ...rest } = h;
      return rest;
    });
  const dropHeld = (id: string) =>
    setHeld((h) => {
      const { [id]: _gone, ...rest } = h;
      return rest;
    });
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
        provisionalCount={provisional.data.filter(inView).length}
        questions={shown}
        tasks={ownerTasks}
        needCount={openCount + decisionCount}
        decisions={{
          count: decisionCount,
          body:
            shownDecisions.length === 0 ? (
              <p className="px-5 py-3 text-sm text-muted">
                {pendingDecisions.isPending ? 'Loading…' : 'No decisions waiting for a verdict.'}
              </p>
            ) : (
              <div>
                {shownDecisions.map((d) => (
                  <DecisionInboxRow
                    key={d.id}
                    decision={d}
                    projectName={projectNameById.get(d.projectId) ?? d.projectId}
                    href={decisionHrefOf(d.id)}
                    selected={d.id === selectedDecision?.id}
                    now={now}
                    verdictLabel={heldDecisions[d.id]?.label ?? null}
                    onVerdict={(dec, status) =>
                      setHeldDecisions((h) => ({
                        ...h,
                        [dec.id]: { decision: dec, label: status === 'accepted' ? 'Accepted' : 'Rejected' },
                      }))
                    }
                    onFold={() => {
                      if (selectedDecision?.id !== d.id) return;
                      const next = nextAfterFold(
                        shownDecisions.map((x) => x.id),
                        d.id,
                        Object.keys(heldDecisions),
                      );
                      setParams(withParams({ decision: next }), { replace: true });
                    }}
                    onGone={() => dropHeldDecision(d.id)}
                  />
                ))}
              </div>
            ),
        }}
        renderRow={(q) => {
          const asker = askerOf(q);
          return (
            <QuestionListRow
              key={q.id}
              question={q}
              href={hrefOf(q.id)}
              selected={q.id === selected?.id}
              task={q.taskTitle ? { key: q.taskKey, title: q.taskTitle } : null}
              askerState={tab === 'open' && asker ? agentState(asker, now) : null}
              now={now}
              blocks={tab === 'open' ? blocksOf.get(q.taskId) : undefined}
              answeredLabel={held[q.id]?.label ?? null}
              onAnswered={(question, label) => setHeld((h) => ({ ...h, [question.id]: { question, label } }))}
              onFold={() => {
                if (selected?.id !== q.id) return;
                select(
                  nextAfterFold(
                    shown.map((x) => x.id),
                    q.id,
                    Object.keys(held),
                  ),
                );
              }}
              onGone={() => dropHeld(q.id)}
            />
          );
        }}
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
                onChange: (on) => {
                  writeViewPref('inbox', 'for', on ? 'me' : 'all');
                  setParams(withParams({ for: on ? 'me' : null, question: null }), { replace: true });
                },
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
      {tab === 'decisions' ? (
        selectedDecision ? (
          <DecisionDetail
            key={selectedDecision.id}
            decision={selectedDecision}
            projectName={projectNameById.get(selectedDecision.projectId) ?? selectedDecision.projectId}
          />
        ) : (
          <section
            aria-label="Selected decision"
            className="flex min-w-0 flex-[2_1_520px] flex-col px-5 py-6 md:px-8 md:py-7"
          >
            <div className="w-full max-w-[640px]">
              <EmptyState
                title="No decisions waiting"
                description="ADR proposals agents make with propose_decision land here for your verdict."
              />
            </div>
          </section>
        )
      ) : tab === 'review' ? (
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
                title={
                  tab === 'provisional'
                    ? 'No provisional decisions'
                    : tab !== 'open'
                      ? 'No answered questions yet'
                      : ownerTasks.length > 0
                        ? 'No open questions'
                        : 'Nothing waiting on you'
                }
                illustration={tab === 'open' ? <GhostedChat className="h-auto w-full" /> : undefined}
                description={
                  tab === 'open'
                    ? 'Questions agents ask with ask_human land here; answering lets the agent resume.'
                    : tab === 'provisional'
                      ? 'Decisions agents take while you are away land here to confirm or overturn.'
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
          filter={agentFilter}
          onFilter={setAgentFilter}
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
