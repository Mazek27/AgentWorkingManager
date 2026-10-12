import { Link } from 'react-router';
import type { QuestionWithProject } from '@/api/queries';
import { useScrollIntoViewWhen } from '@/hooks/useScrollIntoViewWhen';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { selectedRowClass } from '@/components/ui/Card';
import type { AgentState } from '@/lib/agents/agents';
import { cn } from '@/lib/utils';

/**
 * One Inbox row (a `Link` to its `?question=` deep link): `project · agent` (`→ user` when addressed) + compact age, the question (600),
 * the task title with an `agent idle` / `agent stale` chip when the asker is not live. The selected row is white
 * with the inset accent bar and `aria-current`.
 */
export function QuestionListRow({
  question,
  href,
  selected,
  taskTitle,
  askerState,
  now,
}: {
  question: QuestionWithProject;
  href: string;
  selected: boolean;
  taskTitle: string | null;
  /** Null when the asker is unknown or the row is on the Answered tab (no chip). */
  askerState: AgentState | null;
  now: number;
}) {
  const ref = useScrollIntoViewWhen<HTMLAnchorElement>(selected);
  const at = question.status === 'open' ? question.createdAt : (question.answeredAt ?? question.updatedAt);
  return (
    <Link
      ref={ref}
      to={href}
      replace
      aria-current={selected ? 'true' : undefined}
      className={cn('flex flex-col gap-1 border-t border-line px-5 py-3.5 last:border-b hover:bg-surface', selected && ['bg-surface', selectedRowClass])}
    >
      <span className="flex justify-between gap-2 text-xs text-muted">
        <span className="truncate">
          {question.projectName} · {question.askedByName ?? 'agent'}
          {question.toUserName && ` → ${question.toUserName}`}
        </span>
        <RelativeTime iso={at} now={now} format="compact" className="shrink-0" />
      </span>
      <span className="break-words font-semibold">{question.question}</span>
      {(taskTitle || (askerState && askerState !== 'live')) && (
        <span className="flex flex-wrap items-center gap-2 text-[13px] text-fg-body">
          {taskTitle && <span className="min-w-0 break-words">{taskTitle}</span>}
          {askerState === 'idle' && <Badge tone="amber">agent idle</Badge>}
          {askerState === 'stale' && <Badge tone="red">agent stale</Badge>}
        </span>
      )}
    </Link>
  );
}
