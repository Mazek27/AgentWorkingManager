import { useState } from 'react';
import type { FormEvent } from 'react';
import type { Question } from '@awm/shared';
import { ApiError } from '@/api/client';
import { useAnswerQuestion, useCancelQuestion, useProjectAgents } from '@/api/queries';
import { useTick } from '@/hooks/useTick';
import { btnLink, btnPurple, input } from '@/lib/ui';
import { LiveDot } from '@/components/common/LiveDot';
import { agentState, agentStateTitle } from '@/lib/agents';
import { timeAgo } from '@/lib/format';

function errorText(err: Error): string {
  if (err instanceof ApiError && err.status === 409) return 'Already answered or closed; refreshing.';
  return err.message;
}

/** Option button of the task-page question card: white, `purple-option` border, 40px. */
const optionBtn =
  'inline-flex min-h-10 items-center rounded-ctl border border-purple-option bg-surface px-3.5 py-[9px] text-left text-sm text-fg transition-colors hover:bg-purple-chip disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple';

/**
 * An open question to the human, as the task-page question card (spec 3.6): purple panel, "<agent> is waiting for your answer",
 * option buttons, a single-line input + purple Send, Dismiss as a text link.
 */
export function QuestionCard({
  question,
  subtaskTitle,
  autoFocus = false,
}: {
  question: Question;
  subtaskTitle?: string;
  autoFocus?: boolean;
}) {
  const now = useTick();
  const agents = useProjectAgents(question.projectId);
  const answer = useAnswerQuestion();
  const cancel = useCancelQuestion();
  const [text, setText] = useState('');
  const asker = agents.data?.find((a) => a.id === question.askedByAgentId);
  const askerState = asker ? agentState(asker, now) : null;
  const busy = answer.isPending || cancel.isPending;
  const error = answer.error ?? cancel.error;

  const send = (value: string) => {
    const v = value.trim();
    if (!v || busy) return;
    answer.mutate({ question, answer: v }, { onSuccess: () => setText('') });
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send(text);
  };
  const dismiss = () => {
    if (!window.confirm('Dismiss this question? The agent will see it as cancelled.')) return;
    cancel.mutate({ question });
  };
  const offline = askerState && askerState !== 'live';
  const askerName = asker?.name ?? question.askedByName ?? 'An agent';
  return (
    <section
      aria-labelledby={`question-${question.id}-heading`}
      className="flex flex-col gap-3 rounded-card border border-purple-border bg-purple-panel px-[18px] py-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={`question-${question.id}-heading`} className="flex items-center gap-1.5 text-sm font-semibold text-purple-text">
          {asker && askerState && <LiveDot state={askerState} title={agentStateTitle(asker, now)} />}
          {askerName} is waiting for your answer
        </h2>
        <span className="text-[13px] text-purple-text">asked {timeAgo(question.createdAt, now)}</span>
      </div>
      {subtaskTitle && <p className="text-[13px] text-muted">on subtask &ldquo;{subtaskTitle}&rdquo;</p>}
      <p className="whitespace-pre-wrap break-words text-base font-semibold">{question.question}</p>
      {question.options && question.options.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {question.options.map((o) => (
            <button key={o} type="button" className={optionBtn} disabled={busy} onClick={() => send(o)}>
              {o}
            </button>
          ))}
        </div>
      )}
      <form onSubmit={submit} className="flex flex-wrap gap-2">
        <label htmlFor={`question-${question.id}-answer`} className="sr-only">
          Your answer
        </label>
        <input
          id={`question-${question.id}-answer`}
          type="text"
          className={`${input} min-w-0 flex-[1_1_260px] border-purple-option px-3 py-[9px]`}
          maxLength={10000}
          placeholder="Or write your own answer"
          value={text}
          autoFocus={autoFocus}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" className={`${btnPurple} min-h-10 px-4`} disabled={busy || !text.trim()}>
          {answer.isPending ? 'Sending...' : 'Send'}
        </button>
      </form>
      {error && <p className="text-sm text-red-text">{errorText(error)}</p>}
      <div className="flex flex-wrap items-center gap-3 text-[13px]">
        <button type="button" className={`${btnLink} text-muted`} disabled={busy} onClick={dismiss}>
          Dismiss
        </button>
        {offline && <span className="text-muted">Agent offline; it will see the answer on its next get_task.</span>}
      </div>
    </section>
  );
}
