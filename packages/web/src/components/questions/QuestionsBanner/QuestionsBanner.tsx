import { Link } from 'react-router';
import type { Question, TaskRef } from '@awm/shared';
import { countLabel } from '@/lib/format';
import { sortQuestions } from '@/lib/inbox/inbox';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { inboxQuestionHref, taskHref } from '@/lib/nav/hrefs';

/**
 * Single-line questions banner of the board (spec 3.1): "N questions" purple pill, the newest open question as
 * `<agent> asks on "<task>": <question>` (truncated; the task title links to the task with the question focused)
 * and an "Answer in Inbox" ghost link. Renders nothing without open questions.
 */
export function QuestionsBanner({
  questions,
  taskIndex,
}: {
  /** The project's open questions (`useProjectQuestions(projectId, 'open')`). */
  questions: readonly Question[];
  /** Task titles by id (the unfiltered task list); falls back to `#<taskId>`. */
  taskIndex?: ReadonlyMap<string, TaskRef>;
}) {
  if (questions.length === 0) return null;
  const n = questions.length;
  const q = sortQuestions(questions)[0]!;
  const title = taskIndex?.get(q.taskId)?.title ?? `#${q.taskId}`;
  return (
    <section
      aria-label="Questions waiting for you"
      className="flex flex-wrap items-center gap-x-3.5 gap-y-2 rounded-board border border-purple-border bg-purple-panel px-4 py-3"
    >
      <Badge tone="purple" solid semantic className="px-2.5">
        {countLabel(n, 'question')}
      </Badge>
      <Tip content={q.question}>
        <p className="min-w-0 flex-[1_1_320px] truncate text-sm text-fg-body">
          <strong className="font-semibold text-fg">{q.askedByName ?? 'An agent'}</strong> asks on{' '}
          <Link
            to={taskHref({ id: q.taskId, projectId: q.projectId, openQuestions: 1 })}
            className="font-medium text-fg underline-offset-2 hover:underline"
          >
            “{title}”
          </Link>
          : {q.question}
        </p>
      </Tip>
      <Button asChild variant="ghostPurple">
        <Link to={inboxQuestionHref(q.id)}>Answer in Inbox</Link>
      </Button>
    </section>
  );
}
