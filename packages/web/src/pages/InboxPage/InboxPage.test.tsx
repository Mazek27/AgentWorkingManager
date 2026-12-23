import type { Agent, OverviewSummary, ProjectWithCounts, Question, WaitingItem } from '@awm/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { sortQuestions } from '@/lib/inbox/inbox';
import { InboxPage } from './InboxPage';

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const agent = {
  id: 'a1',
  name: 'worktree-ui',
  projectId: 'p1',
  sessionLabel: null,
  role: null,
  description: null,
  registeredAt: iso(60 * 60_000),
  lastSeenAt: iso(10_000),
  staleAt: null,
  removedAt: null,
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
  parentAgentId: null,
} satisfies Agent;

const question = (id: string, createdAt: string, extra: Partial<Question> = {}): Question => ({
  id,
  projectId: 'p1',
  taskId: 't1',
  subtaskId: null,
  askedByAgentId: 'a1',
  askedByName: 'worktree-ui',
  question: `Question ${id}?`,
  options: ['Skip unmapped labels', 'Create the task without a template'],
  kind: null,
  status: 'open',
  answer: null,
  answeredByAgentId: null,
  toUserId: null,
  toUserName: null,
  answeredByUserId: null,
  answeredByUserName: null,
  answeredAt: null,
  cancelReason: null,
  recommended: null,
  ifNoAnswer: null,
  provisional: null,
  topic: null,
  createdAt,
  updatedAt: createdAt,
  ...extra,
});

const project = { id: 'p1', name: 'AgentWorkingManager', openQuestions: 2 } as unknown as ProjectWithCounts;
const task = {
  id: 't1',
  projectId: 'p1',
  title: 'GitHub import: map labels to templates',
  status: 'in_progress',
  notes: 'First paragraph.\n\nLabel fetch works with pagination.',
  noteEntries: [],
  noteEntriesTotal: 0,
  comments: [],
  commentsTotal: 0,
  documents: [],
  key: 'AWM-7',
  priority: 'p1',
  estimate: 'M',
  labels: [],
  blockedBy: [],
  subtaskCounts: { total: 2, todo: 0, in_progress: 1, blocked: 0, done: 1 },
  subtaskModels: { fable: 0, opus: 0, sonnet: 2, haiku: 0, none: 0 },
  subtasks: [
    { id: 's1', title: 'Read label list', status: 'done', deletedAt: null, model: 'sonnet' },
    { id: 's2', title: 'Mapping UI', status: 'in_progress', deletedAt: null, model: 'sonnet' },
  ],
} as unknown as TaskDetail;

/** A client pre-filled with everything the page reads, so the static render sees `success` queries. */
function seeded(questions: Question[], answered: Question[] = []) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(keys.projects(), [project]);
  const withProject = (list: Question[]) =>
    sortQuestions(list).map((q) => ({
      ...q,
      projectName: project.name,
      taskKey: 'AWM-7',
      taskTitle: 'GitHub import: map labels to templates',
    }));
  qc.setQueryData(
    keys.waiting(),
    sortQuestions(withProject(questions))
      .reverse()
      .map(
        (q): WaitingItem => ({
          kind: 'question',
          id: q.id,
          projectId: q.projectId,
          projectName: q.projectName,
          taskId: q.taskId,
          taskKey: q.taskKey,
          taskTitle: q.taskTitle,
          since: q.createdAt,
          blocks: [],
          question: q,
        }),
      ),
  );
  qc.setQueryData(keys.questionsAcross('answered'), withProject(answered));
  qc.setQueryData(
    keys.questionsAcross('provisional'),
    withProject(answered.filter((q) => q.provisional === 'pending')),
  );
  qc.setQueryData(keys.overviewSummary(), {
    agents: [],
    tasks: [{ ...task, openQuestions: questions.length }],
  } as unknown as OverviewSummary);
  qc.setQueryData(keys.agents(), [agent]);
  qc.setQueryData(keys.task('t1'), task);
  return qc;
}

const signIn = (qc: QueryClient) =>
  qc.setQueryData(keys.me(), {
    user: {
      id: 'u1',
      name: 'Ola',
      role: 'member',
      isBootstrap: false,
      createdAt: iso(0),
      lastSeenAt: null,
      deactivatedAt: null,
    },
    authRequired: true,
    canManageUsers: false,
  });

const render = (qc: QueryClient, url: string) =>
  renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[url]}>
        <InboxPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('InboxPage', () => {
  it('takes the row task key / title from the question rows, not from the overview summary', () => {
    const qc = seeded([question('k', iso(4 * 60_000))]);
    qc.setQueryData(keys.overviewSummary(), { agents: [], tasks: [] } as unknown as OverviewSummary);
    qc.removeQueries({ queryKey: keys.task('t1') });
    const html = render(qc, '/inbox?question=k');
    const list = html.slice(0, html.indexOf('aria-label="Selected question"'));
    expect(list).toContain('AWM-7');
    expect(list).toContain('GitHub import: map labels to templates');
  });

  it('shows the question kind chip in the detail header chips', () => {
    const qc = seeded([question('k', iso(4 * 60_000), { kind: 'approval', options: null })]);
    const html = render(qc, '/inbox?question=k');
    const header = html.slice(html.indexOf('data-testid="question-header-chips"'));
    expect(header.slice(0, header.indexOf('</div>'))).toContain('Approval');
  });

  it('lists the open questions oldest first, selects the ?question= row and renders its detail', () => {
    const qc = seeded([question('old', iso(60 * 60_000)), question('new', iso(4 * 60_000))]);
    const html = render(qc, '/inbox?question=old');
    expect(html).toContain('Open · 2');
    expect(html.indexOf('Question old?')).toBeLessThan(html.indexOf('Question new?'));
    // The requested row is current; the detail shows its breadcrumb, options, actions and the task cards.
    const rows = [...html.matchAll(/<a [^>]*href="\/inbox\?question=(\w+)"[^>]*>/g)];
    expect(rows.map((m) => m[1])).toEqual(['old', 'new']);
    expect(rows[0]![0]).toContain('aria-current="true"');
    expect(rows[1]![0]).not.toContain('aria-current');
    expect(html).toContain('GitHub import: map labels to templates');
    expect(html).toContain('In progress');
    expect(html).toContain('Open task');
    expect(html).toContain('and is waiting');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('>Send<');
    expect(html).toContain('>Skip<');
    expect(html).toContain('Cancel the question');
    expect(html).toContain('1 / 2');
    expect(html).toContain('aria-label="Open task"');
    expect(html).toContain('AWM-7');
    expect(html).toContain('Mapping UI');
    expect(html).toContain('Label fetch works with pagination.');
    expect(html).not.toContain('First paragraph.');
    expect(html).not.toContain('j / k');
  });

  it('header: purple count chip and the caption; the detail header has the question chip and waiting time', () => {
    const qc = seeded([question('old', iso(60 * 60_000)), question('new', iso(4 * 60_000))]);
    const html = render(qc, '/inbox?question=new');
    expect(html).toMatch(/bg-purple-chip[^"]*font-semibold[^>]*><svg[\s\S]*?<\/svg>2</);
    expect(html).toContain('2 waiting');
    expect(html).not.toContain('notifications');
    expect(html).toMatch(/<svg[\s\S]*?<\/svg>question<\/span>/);
    expect(html).toContain('waiting <time');
    signIn(qc);
    expect(render(qc, '/inbox?question=new')).toContain('2 waiting · 0 notifications');
  });

  it('an answered question flips to the green "answered" chip with who and when; cancelled is a Meta chip', () => {
    const done = question('done', iso(60 * 60_000), {
      status: 'answered',
      answer: 'Yes',
      answeredByUserName: 'Ola',
      answeredAt: iso(5 * 60_000),
    });
    const qc = seeded([], [done]);
    const html = render(qc, '/inbox?tab=answered&question=done');
    expect(html).toMatch(/bg-green-chip[^"]*font-semibold[^>]*><svg[\s\S]*?<\/svg>answered</);
    expect(html).toContain('by Ola');
    const gone = seeded([], [question('gone', iso(60 * 60_000), { status: 'cancelled', answeredAt: iso(5 * 60_000) })]);
    expect(render(gone, '/inbox?tab=answered&question=gone')).toContain('cancelled by agent');
  });

  it('falls back to the first row and pre-filters by ?project=', () => {
    const qc = seeded([question('only', iso(1000))]);
    expect(render(qc, '/inbox')).toContain('aria-current="true"');
    const filtered = render(qc, '/inbox?project=other');
    expect(filtered).toContain('Open · 0');
    expect(filtered).not.toContain('Question only?');
  });

  it('a signed-in user can narrow to questions for them (?for=me): addressed to them or to anyone', () => {
    const qc = seeded([
      question('mine', iso(1000), { toUserId: 'u1', toUserName: 'Ola' }),
      question('theirs', iso(2000), { toUserId: 'u2', toUserName: 'Bartek' }),
      question('anyone', iso(3000)),
    ]);
    // Anonymous: no All / For me control, every question listed.
    expect(render(qc, '/inbox')).not.toContain('aria-label="Questions for"');
    qc.setQueryData(keys.me(), {
      user: {
        id: 'u1',
        name: 'Ola',
        role: 'member',
        isBootstrap: false,
        createdAt: iso(0),
        lastSeenAt: null,
        deactivatedAt: null,
      },
      authRequired: true,
      canManageUsers: false,
      canInvite: false,
    });
    const all = render(qc, '/inbox');
    expect(all).toContain('aria-label="Questions for"');
    expect(all).toContain('Question theirs?');
    expect(all).toContain('→ Bartek');
    const mine = render(qc, '/inbox?for=me');
    expect(mine).toContain('Question mine?');
    expect(mine).toContain('Question anyone?');
    expect(mine).not.toContain('Question theirs?');
  });

  it('shows the empty state without open questions and the read-only Answered tab', () => {
    const answered = question('done', iso(3 * 60_000), {
      status: 'answered',
      answer: 'Skip unmapped labels\n\nand tag them',
      answeredAt: iso(60_000),
    });
    const qc = seeded([], [answered]);
    const empty = render(qc, '/inbox');
    expect(empty).toContain('Nothing waiting on you');
    expect(empty).not.toContain('>Send<');
    expect(empty).toMatch(/role="status" aria-live="polite"[^>]*>\d+ need your input/);
    expect(empty).toContain('Decisions · 0');
    const tab = render(qc, '/inbox?tab=answered');
    expect(tab).toContain('Question done?');
    expect(tab).toContain('aria-pressed="true"');
    expect(tab).toContain('and tag them');
    expect(tab).not.toContain('>Send<');
    expect(tab).not.toContain('and is waiting');
  });

  it('lists owner-action tasks by age with the questions; For me keeps them, ?project= filters them', () => {
    const qc = seeded([question('k', iso(60_000), { toUserId: 'u2' })]);
    const owner: WaitingItem = {
      kind: 'task',
      id: 't5',
      projectId: 'p1',
      projectName: project.name,
      taskId: 't5',
      taskKey: 'AWM-5',
      taskTitle: 'Buy the domain',
      since: iso(60 * 60_000),
      blocks: [],
      question: null,
    };
    qc.setQueryData(keys.waiting(), [owner, ...(qc.getQueryData(keys.waiting()) as WaitingItem[])]);
    const html = render(qc, '/inbox');
    expect(html.indexOf('Buy the domain')).toBeLessThan(html.indexOf('Question k?'));
    signIn(qc);
    const mine = render(qc, '/inbox?for=me');
    expect(mine).toContain('Buy the domain');
    expect(mine).not.toContain('Question k?');
    expect(mine).toContain('No open questions');
    expect(render(qc, '/inbox?project=other')).not.toContain('Buy the domain');
  });

  it('adds the "To review" tab for tasks in review and shows the review pane', () => {
    const qc = seeded([]);
    const review = {
      ...task,
      id: 't9',
      title: 'Fix login',
      status: 'in_review',
      projectName: 'AgentWorkingManager',
      openQuestions: 0,
      updatedAt: iso(5 * 60_000),
      assignedAgent: agent,
      subtaskCounts: { total: 2, todo: 0, in_progress: 0, blocked: 0, done: 2 },
    };
    qc.setQueryData(keys.overviewSummary(), { agents: [], tasks: [review] } as unknown as OverviewSummary);
    qc.setQueryData(keys.task('t9'), { ...review, summary: null, dodCheck: null });
    const open = render(qc, '/inbox');
    expect(open).toContain('To review · 1');
    const tab = render(qc, '/inbox?tab=review');
    expect(tab).toContain('href="/inbox?tab=review&amp;task=t9"');
    expect(tab).toContain('2/2 subtasks done');
    expect(tab).toContain('Waiting for your review');
    expect(tab).toContain('>Approve</button>');
    expect(tab).not.toContain('Nothing waiting on you');
  });

  it('a signed-in user gets Questions | Notifications tabs (with the unread count); anonymous gets none', () => {
    const qc = seeded([question('q', iso(1000))]);
    const anon = render(qc, '/inbox?tab=notifications');
    expect(anon).not.toContain('Notifications');
    expect(anon).toContain('Question q?');
    signIn(qc);
    qc.setQueryData(keys.notificationUnreadCount(), { unreadCount: 3 });
    const html = render(qc, '/inbox');
    expect(html).toMatch(/<button[^>]*role="tab"[^>]*aria-selected="true"[^>]*>Questions<\/button>/);
    expect(html).toMatch(/>Notifications <span[^>]*>.*?class="sr-only"[^>]*>3<\/span>/);
    expect(html).toContain('Question q?');
  });

  it('?tab=notifications shows the feed instead of the question panes', () => {
    const qc = seeded([question('q', iso(1000))]);
    signIn(qc);
    const notification = {
      id: 'n1',
      projectId: 'p1',
      taskId: 't1',
      subtaskId: null,
      activityId: null,
      kind: 'blocked',
      reason: 'watching',
      title: 'Task blocked',
      body: 'Fix login',
      url: '/projects/p1/tasks/t1',
      actorName: 'claude-code',
      createdAt: iso(60_000),
      readAt: null,
    };
    const page = {
      pages: [{ notifications: [notification], unreadCount: 1, nextBefore: null }],
      pageParams: [undefined],
    };
    qc.setQueryData(keys.notificationFeed(false), page);
    qc.setQueryData(keys.notificationUnreadCount(), { unreadCount: 1 });
    const html = render(qc, '/inbox?tab=notifications');
    expect(html).toContain('Task blocked');
    expect(html).toContain('Mark all read');
    expect(html).not.toContain('Question q?');
  });

  it('?tab=notifications&kind=mentioned shows the Mentions view', () => {
    const qc = seeded([question('q', iso(1000))]);
    signIn(qc);
    qc.setQueryData(keys.notificationFeed(false, 'mentioned'), {
      pages: [{ notifications: [], unreadCount: 0, nextBefore: null }],
      pageParams: [undefined],
    });
    const html = render(qc, '/inbox?tab=notifications&kind=mentioned');
    expect(html).toContain('No mentions yet');
    expect(html).toMatch(/<button[^>]*aria-selected="true"[^>]*>Mentions<\/button>/);
  });

  it('?tab=provisional lists the pending decisions with Confirm; the Answered tab leaves them out', () => {
    const pending = question('prov', iso(60_000), {
      status: 'answered',
      answer: 'Skip unmapped labels',
      recommended: 'Skip unmapped labels',
      provisional: 'pending',
    });
    const qc = seeded([], [pending]);
    expect(render(qc, '/inbox')).toContain('Provisional · 1');
    const tab = render(qc, '/inbox?tab=provisional');
    expect(tab).toContain('Question prov?');
    expect(tab).toContain('provisional decision');
    expect(tab).toContain('>Confirm</button>');
    expect(tab).not.toContain('Cancel the question');
    expect(tab).not.toContain('and is waiting');
    expect(render(qc, '/inbox?tab=answered')).not.toContain('Question prov?');
    expect(render(seeded([]), '/inbox')).not.toContain('Provisional ·');
  });

  it('has no "To review" tab without the review gate or tasks in review', () => {
    expect(render(seeded([]), '/inbox')).not.toContain('To review');
  });
});
