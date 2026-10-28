import type { Question } from '@awm/shared';
import { RelativeTime } from '@/components/common/RelativeTime';
import { cardVariants } from '@/components/ui/Card';
import { useTick } from '@/hooks/useTick';

/** Answered and cancelled questions of a task (collapsed by default). */
export function QuestionHistory({ questions }: { questions: Question[] }) {
  const now = useTick(30_000);
  if (questions.length === 0) return null;
  return (
    <details className={cardVariants({ className: 'p-3' })}>
      <summary className="cursor-pointer text-sm font-semibold">
        Past questions <span className="font-normal opacity-60">{questions.length}</span>
      </summary>
      <ul className="mt-2 space-y-3">
        {questions.map((q) => (
          <li key={q.id} className="text-sm">
            <p className="whitespace-pre-wrap break-words">
              <span className="font-medium">{q.askedByName ?? 'Agent'}:</span> {q.question}
            </p>
            {q.status === 'answered' ? (
              <p className="mt-0.5 whitespace-pre-wrap break-words text-fg-body">
                <span className="font-medium">Answer:</span> {q.answer}
              </p>
            ) : (
              <p className="mt-0.5 whitespace-pre-wrap break-words text-muted">
                Cancelled{q.cancelReason ? `: ${q.cancelReason}` : ''}
              </p>
            )}
            <p className="text-xs text-muted">
              {q.status === 'answered' ? `answered ${q.answeredByAgentId ? 'by an agent' : 'by you'}` : 'closed'}{' '}
              {q.answeredAt ? <RelativeTime iso={q.answeredAt} now={now} /> : ''}
            </p>
          </li>
        ))}
      </ul>
    </details>
  );
}
