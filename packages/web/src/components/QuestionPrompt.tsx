import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link } from 'react-router';
import type { Question } from '@awm/shared';
import { ApiError } from '../api/client';
import { useAnswerQuestion, useCancelQuestion, useProjectAgents } from '../api/queries';
import { useTick } from '../hooks/useTick';
import { agentState, agentStateTitle, timeAgo } from '../lib/format';
import { btn, btnLink, btnPrimary, btnPurple, input } from '../lib/ui';
import { LiveDot } from './LiveDot';

function errorText(err: Error): string {
  if (err instanceof ApiError && err.status === 409) return 'Already answered or closed; refreshing.';
  return err.message;
}

/** Option button of the task-page question card: white, `purple-option` border, 40px. */
const optionBtn =
  'inline-flex min-h-10 items-center rounded-ctl border border-purple-option bg-surface px-3.5 py-[9px] text-left text-sm text-fg transition-colors hover:bg-purple-chip disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple';

/**
 * An open question to the human: text, asker, option buttons (one click answers), a free-text answer
 * (Ctrl/Cmd+Enter submits) and Dismiss (cancels the question). `task` adds a link to the task (project banner).
 *
 * `variant="card"` is the task-page question card (spec 3.6): purple panel, "<agent> is waiting for your answer",
 * option buttons, a single-line input + purple Send, Dismiss as a text link.
 */
export function QuestionPrompt({
  question,
  task,
  subtaskTitle,
  autoFocus = false,
  variant = 'default',
}: {
  question: Question;
  task?: { id: string; title: string };
  subtaskTitle?: string;
  autoFocus?: boolean;
  variant?: 'default' | 'card';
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

  if (variant === 'card') {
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

  return (
    <div className="rounded-lg border border-violet-200 bg-violet-50/60 p-3 ring-1 ring-inset ring-violet-200 dark:border-violet-900 dark:bg-violet-950/30 dark:ring-violet-900">
      <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-zinc-400">
        {asker && askerState ? (
          <span className="inline-flex items-center gap-1.5 font-medium text-slate-700 dark:text-zinc-200">
            <LiveDot state={askerState} title={agentStateTitle(asker, now)} />
            {asker.name}
          </span>
        ) : (
          <span className="font-medium text-slate-700 dark:text-zinc-200">{question.askedByName ?? 'An agent'}</span>
        )}
        <span>asked {timeAgo(question.createdAt, now)}</span>
        {task && (
          <Link
            to={`/projects/${question.projectId}/tasks/${task.id}?focus=question`}
            className="min-w-0 truncate text-violet-700 hover:underline dark:text-violet-300"
          >
            {task.title}
          </Link>
        )}
        {subtaskTitle && <span className="truncate">on subtask "{subtaskTitle}"</span>}
      </div>
      <p className="whitespace-pre-wrap break-words text-sm text-slate-900 dark:text-zinc-100">{question.question}</p>
      {question.options && question.options.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {question.options.map((o) => (
            <button key={o} type="button" className={btn} disabled={busy} onClick={() => send(o)}>
              {o}
            </button>
          ))}
        </div>
      )}
      <form onSubmit={submit} className="mt-2 space-y-2">
        <textarea
          aria-label="Answer"
          className={input}
          rows={2}
          maxLength={10000}
          placeholder="Your answer (Ctrl+Enter to send)"
          value={text}
          autoFocus={autoFocus}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              send(text);
            }
          }}
        />
        {error && <p className="text-sm text-red-600 dark:text-red-400">{errorText(error)}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" className={btnPrimary} disabled={busy || !text.trim()}>
            {answer.isPending ? 'Sending...' : 'Answer'}
          </button>
          <button type="button" className={btn} disabled={busy} onClick={dismiss}>
            Dismiss
          </button>
          {offline && (
            <span className="text-xs text-slate-500 dark:text-zinc-400">
              Agent offline; it will see the answer on its next get_task.
            </span>
          )}
        </div>
      </form>
    </div>
  );
}
