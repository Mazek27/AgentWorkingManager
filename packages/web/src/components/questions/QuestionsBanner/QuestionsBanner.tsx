import type { Question, TaskRef } from '@awm/shared';
import { Link } from 'react-router';
import { QuestionIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { sortQuestions } from '@/lib/inbox/inbox';
import { inboxQuestionHref } from '@/lib/nav/hrefs';

/**
 * Questions banner of the board (V02): purple panel with a `needs input N` chip (its tooltip holds the newest open
 * question as `<agent> asks on "<task>": <question>`), "N questions waiting for you" and an "Open inbox" link. Renders nothing without open questions.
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
  const asker = q.askedByName ?? 'An agent';
  return (
    <section
      aria-label="Questions waiting for you"
      className="flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-ctl border border-purple-border bg-purple-panel px-3 py-2 text-[13px]"
    >
      <Badge tone="purple" semantic icon={<QuestionIcon />} tip={`${asker} asks on “${title}”: ${q.question}`}>
        needs input {n}
      </Badge>
      <span className="text-fg-body">{n === 1 ? '1 question' : `${n} questions`} waiting for you</span>
      <span className="flex-1" />
      <Button asChild variant="link" className="font-semibold">
        <Link to={inboxQuestionHref(q.id)}>Open inbox</Link>
      </Button>
    </section>
  );
}
