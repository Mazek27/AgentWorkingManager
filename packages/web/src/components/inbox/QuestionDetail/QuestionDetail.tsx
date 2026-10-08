import { useState } from 'react';
import { Link } from 'react-router';
import type { Agent, Status } from '@awm/shared';
import { ApiError } from '@/api/client';
import { useAnswerQuestion, useCancelQuestion, useTask, type QuestionWithProject } from '@/api/queries';
import { useHotkeys } from '@/hooks/useHotkeys';
import { answeredOption, composeAnswer } from '@/lib/inbox';
import { btn, btnLink, btnPrimaryLg, card, eyebrow, input } from '@/lib/ui';
import { LiveDot } from '@/components/common/LiveDot';
import { StatusBadge } from '@/components/common/StatusBadge';
import { Dot } from '@/components/ui/Dot';
import { OptionButtons } from '@/components/inbox/OptionButtons';
import { TaskSummaryCards } from '@/components/inbox/TaskSummaryCards';
import { agentState, agentStateTitle } from '@/lib/agents';
import { timeAgo } from '@/lib/format';
import { taskPath } from '@/lib/hrefs';

function errorText(err: Error): string {
  if (err instanceof ApiError && err.status === 409) return 'Already answered or closed; refreshing.';
  return err.message;
}

/**
 * Right pane of the Inbox: breadcrumb + status chip + "Open task", the asker line, the question, the option
 * buttons (digits `1`..`9` pick, again unpicks), the note textarea, Send answer (Ctrl+Enter) / Skip for now /
 * Dismiss, then the task summary cards (`useTask`). An answered question renders read-only with its answer.
 * Mount with `key={question.id}` so the draft resets per question.
 */
export function QuestionDetail({
  question,
  asker,
  taskHint,
  now,
  onResolved,
  onSkip,
}: {
  question: QuestionWithProject;
  asker: Agent | undefined;
  /** Title / status from the overview while the task detail loads (or when it is not an overview task). */
  taskHint: { title: string; status: Status } | undefined;
  now: number;
  /** After a successful answer or dismiss: the page selects the next question. */
  onResolved: () => void;
  onSkip: () => void;
}) {
  const readOnly = question.status !== 'open';
  const task = useTask(question.taskId);
  const answer = useAnswerQuestion();
  const cancel = useCancelQuestion();
  const [option, setOption] = useState<string | null>(null);
  const [note, setNote] = useState('');

  const options = question.options ?? [];
  const title = task.data?.title ?? taskHint?.title ?? 'Task';
  const status = task.data?.status ?? taskHint?.status;
  const taskHref = taskPath(question.projectId, question.taskId, { focusQuestion: true });
  const askerState = asker ? agentState(asker, now) : null;
  const askerName = asker?.name ?? question.askedByName ?? 'An agent';
  const subtaskTitle = question.subtaskId ? task.data?.subtasks.find((s) => s.id === question.subtaskId)?.title : undefined;
  const busy = answer.isPending || cancel.isPending;
  const error = answer.error ?? cancel.error;
  const text = composeAnswer(option, note);

  const send = (): void | false => {
    if (readOnly || busy || !text) return false;
    answer.mutate({ question, answer: text }, { onSuccess: onResolved });
  };
  const dismiss = () => {
    if (busy) return;
    if (!window.confirm('Dismiss this question? The agent will see it as cancelled.')) return;
    cancel.mutate({ question }, { onSuccess: onResolved });
  };

  useHotkeys(
    Object.fromEntries(options.slice(0, 9).map((o, i) => [String(i + 1), () => setOption((cur) => (cur === o ? null : o))])),
    { enabled: !readOnly, chords: { 'Ctrl+Enter': send } },
  );

  return (
    <section aria-label="Selected question" className="flex min-w-0 flex-[2_1_520px] flex-col gap-5 px-5 py-6 md:px-8 md:py-7">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 text-[13px] text-muted">
          <Link to={`/projects/${question.projectId}`} className="hover:underline">
            {question.projectName}
          </Link>
          <span aria-hidden>/</span>
          <Link to={taskHref} className="font-semibold text-fg hover:underline">
            {title}
          </Link>
          {status && <StatusBadge status={status} />}
        </div>
        <Link to={taskHref} className={btnLink}>
          Open task
        </Link>
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2 text-[13px] text-muted">
          {asker && askerState ? <LiveDot state={askerState} title={agentStateTitle(asker, now)} emphasis /> : <Dot tone="neutral" />}
          <span>
            <strong className="font-semibold text-fg">{askerName}</strong> asked {timeAgo(question.createdAt, now)}
            {readOnly ? '' : ' and is waiting'}
          </span>
        </div>
        <h2 className="max-w-[720px] whitespace-pre-wrap break-words text-[22px] font-semibold leading-[1.3]">{question.question}</h2>
        {subtaskTitle && <p className="max-w-[720px] text-fg-body">On subtask “{subtaskTitle}”.</p>}
      </div>

      {readOnly ? (
        <div className="flex max-w-[720px] flex-col gap-2">
          {options.length > 0 && (
            <OptionButtons options={options} selected={answeredOption(options, question.answer)} onSelect={() => {}} readOnly />
          )}
          <div className={`${card} flex flex-col gap-2 px-4 py-3.5`}>
            <div className={eyebrow}>
              Answer · {question.answeredByAgentId ? 'an agent' : 'you'} · {timeAgo(question.answeredAt ?? question.updatedAt, now)}
            </div>
            <p className="whitespace-pre-wrap break-words">{question.answer}</p>
          </div>
        </div>
      ) : (
        <form
          className="flex max-w-[720px] flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          {options.length > 0 && <OptionButtons options={options} selected={option} onSelect={setOption} />}
          <label htmlFor="inbox-note" className="mt-1.5 text-xs font-semibold text-fg-body">
            {options.length > 0 ? 'Add a note to your answer (optional)' : 'Your answer'}
          </label>
          <textarea
            id="inbox-note"
            rows={3}
            maxLength={10000}
            className={`${input} resize-y rounded-board px-3 py-2.5`}
            placeholder={options.length > 0 ? 'Anything the agent should know' : 'Type your answer (Ctrl+Enter to send)'}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          {error && <p className="text-sm text-red-text">{errorText(error)}</p>}
          <div className="flex flex-wrap items-center gap-2.5">
            <button type="submit" className={btnPrimaryLg} disabled={busy || !text}>
              {answer.isPending ? 'Sending...' : 'Send answer'}
            </button>
            <button type="button" className={`${btn} min-h-10 px-4`} disabled={busy} onClick={onSkip}>
              Skip for now
            </button>
            <span className="text-[13px] text-muted">
              {askerState && askerState !== 'live'
                ? 'The agent is offline; it sees the answer on its next call.'
                : 'The agent resumes as soon as you answer.'}
            </span>
            <button type="button" className={`${btnLink} ml-auto`} disabled={busy} onClick={dismiss} title="Cancel the question">
              {cancel.isPending ? 'Dismissing...' : 'Dismiss'}
            </button>
          </div>
        </form>
      )}

      <TaskSummaryCards task={task.data} />
    </section>
  );
}
