import { Link } from 'react-router';
import type { QuestionWithProject } from '@/api/queries';
import { DashedCircleIcon, PauseIcon } from '@/components/common/BadgeIcons';
import { LiveDot } from '@/components/common/LiveDot';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { selectedRowClass } from '@/components/ui/Card';
import { useScrollIntoViewWhen } from '@/hooks/useScrollIntoViewWhen';
import type { AgentState } from '@/lib/agents/agents';
import { answerMayBeMoot } from '@/lib/inbox/inbox';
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
}: {
  question: QuestionWithProject;
  href: string;
  selected: boolean;
  task: { key?: string | null; title: string } | null;
  /** Null when the asker is unknown or the row is on the Answered tab (no chip). */
  askerState: AgentState | null;
  now: number;
}) {
  const ref = useScrollIntoViewWhen<HTMLAnchorElement>(selected);
  const open = question.status === 'open';
  const kind = questionKind(question);
  const at = open ? question.createdAt : (question.answeredAt ?? question.updatedAt);
  return (
    <Link
      ref={ref}
      to={href}
      replace
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'flex flex-col gap-1 border-t border-line px-5 py-3.5 last:border-b hover:bg-surface',
        selected && ['bg-surface', selectedRowClass],
      )}
    >
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
        {askerState && <LiveDot state={askerState} />}
        <span className="min-w-0 truncate font-bold text-fg">
          {question.askedByName ?? 'agent'}
          {question.toUserName && ` → ${question.toUserName}`}
        </span>
        <span className="shrink-0">
          {open ? 'asked' : 'answered'} <RelativeTime iso={at} now={now} format="compact" />
        </span>
        {kind && (
          <Badge tone={QUESTION_KIND_TONES[kind]} className="shrink-0">
            {QUESTION_KIND_LABELS[kind]}
          </Badge>
        )}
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
    </Link>
  );
}
