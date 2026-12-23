import type { TaskRef } from '@awm/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import type { QuestionWithProject } from '@/api/queries';
import { CheckIcon, DashedCircleIcon, PauseIcon } from '@/components/common/BadgeIcons';
import { LiveDot } from '@/components/common/LiveDot';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { FoldRow } from '@/components/inbox/FoldRow';
import { ProvisionalBadge } from '@/components/questions/ProvisionalBadge';
import { useQuestionActions } from '@/components/questions/useQuestionActions';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { selectedRowClass } from '@/components/ui/Card';
import { useFoldAway } from '@/hooks/useFoldAway';
import { useScrollIntoViewWhen } from '@/hooks/useScrollIntoViewWhen';
import type { AgentState } from '@/lib/agents/agents';
import { answerMayBeMoot, blocksText } from '@/lib/inbox/inbox';
import { FOLD_DELAY_MS, quickAnswers } from '@/lib/inbox/quickAnswers';
import { QUESTION_KIND_LABELS, QUESTION_KIND_TONES, questionKind } from '@/lib/questions/kind';
import { cn } from '@/lib/utils';

/**
 * One Inbox row (a `Link` to its `?question=` deep link). Line 1: asker state dot, bold agent name (`→ user` when
 * addressed), "asked <age>" (answered tab: "answered <age>"), the question kind chip and the `agent idle` / `agent stale` Alert chip. Line 2:
 * the question (13.5px, 600). Line 3, one line: mono task key, task title (truncated), project name (muted) and the Meta `answer may be moot`
 * for a stale asker. The selected row is white with the inset
 * accent bar and `aria-current`.
 */
export function QuestionListRow({
  question,
  href,
  selected,
  task,
  askerState,
  now,
  blocks = [],
  answeredLabel = null,
  onAnswered,
  onFold,
  onGone,
}: {
  question: QuestionWithProject;
  href: string;
  selected: boolean;
  task: { key?: string | null; title: string } | null;
  /** Null when the asker is unknown or the row is on the Answered tab (no chip). */
  askerState: AgentState | null;
  now: number;
  /** Tasks waiting for this question's task. */
  blocks?: readonly TaskRef[];
  /** The label of the inline answer just sent (held by the page so the row outlives the refetch); null = not answered here. */
  answeredLabel?: string | null;
  /** Called with the chosen label once the inline answer was accepted. */
  onAnswered?: (question: QuestionWithProject, label: string) => void;
  /** The row starts folding away (the page opens the next row). */
  onFold?: () => void;
  /** The fold finished (the page drops the row). */
  onGone?: () => void;
}) {
  const ref = useScrollIntoViewWhen<HTMLAnchorElement>(selected);
  const open = question.status === 'open';
  const kind = questionKind(question);
  const pending = question.provisional === 'pending';
  const at = open || pending ? question.createdAt : (question.answeredAt ?? question.updatedAt);
  const actions = useQuestionActions(question);
  const choices = quickAnswers(question);
  const quick = choices.length > 0;
  const [picked, setPicked] = useState<string | null>(null);
  const done = answeredLabel ?? picked;
  const { gone, reduced } = useFoldAway(answeredLabel !== null, FOLD_DELAY_MS, onFold, onGone);
  const answer = (label: string) => {
    actions.send(label, () => {
      setPicked(label);
      onAnswered?.(question, label);
    });
  };
  return (
    <FoldRow gone={gone} reduced={reduced} className="border-t border-line last:border-b">
      <div className={cn('hover:bg-surface', selected && ['bg-surface', selectedRowClass])}>
        <Link
          ref={ref}
          to={href}
          replace
          aria-current={selected ? 'true' : undefined}
          className={cn('flex flex-col gap-1 px-5 py-3.5', quick && 'pb-2')}
        >
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
            {askerState && <LiveDot state={askerState} />}
            <span className="min-w-0 truncate font-bold text-fg">
              {question.askedByName ?? 'agent'}
              {question.toUserName && ` → ${question.toUserName}`}
            </span>
            <span className="shrink-0">
              {open || pending ? 'asked' : 'answered'} <RelativeTime iso={at} now={now} format="compact" />
            </span>
            {kind && (
              <Badge tone={QUESTION_KIND_TONES[kind]} className="shrink-0">
                {QUESTION_KIND_LABELS[kind]}
              </Badge>
            )}
            {pending && <ProvisionalBadge className="shrink-0" />}
            {askerState === 'idle' && (
              <Badge tone="amber" semantic icon={<PauseIcon />}>
                agent idle
              </Badge>
            )}
            {askerState === 'stale' && (
              <Badge tone="red" semantic icon={<DashedCircleIcon />}>
                agent stale
              </Badge>
            )}
          </span>
          <span className="break-words text-[13.5px] font-semibold">{question.question}</span>
          <span className="flex min-w-0 items-center gap-2 text-xs text-fg-body">
            {task?.key && <span className="shrink-0 font-mono text-[11px] text-muted">{task.key}</span>}
            {task && <span className="min-w-0 truncate">{task.title}</span>}
            <span className="max-w-[40%] shrink-0 truncate text-muted">{question.projectName}</span>
            {answerMayBeMoot(askerState) && <Badge className="shrink-0">answer may be moot</Badge>}
          </span>
          {blocks.length > 0 && <span className="break-words text-xs text-amber-text">{blocksText(blocks)}</span>}
        </Link>
        {quick && (
          <div className="flex flex-wrap items-center gap-2 px-5 pb-3.5">
            {done ? (
              <span
                role="status"
                className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-green-text"
              >
                <CheckIcon />
                {done}
              </span>
            ) : (
              choices.map((c, i) => (
                <Button
                  key={c}
                  size="xs"
                  variant={i === 0 ? 'primary' : 'secondary'}
                  disabled={actions.busy}
                  className="h-auto max-w-full whitespace-normal break-words text-left"
                  onClick={() => answer(c)}
                >
                  {c}
                </Button>
              ))
            )}
            <MutationError error={actions.answer.error} size="xs" conflict="Already answered or closed." />
          </div>
        )}
      </div>
    </FoldRow>
  );
}
