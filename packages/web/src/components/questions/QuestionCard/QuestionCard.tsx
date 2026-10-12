import { useState } from 'react';
import type { FormEvent } from 'react';
import type { Question } from '@awm/shared';
import { useProjectAgents } from '@/api/queries';
import { useTick } from '@/hooks/useTick';
import { AgentDot } from '@/components/common/AgentDot';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { DismissQuestionDialog } from '@/components/questions/DismissQuestionDialog';
import { useQuestionActions } from '@/components/questions/useQuestionActions';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Label } from '@/components/ui/Label';
import { agentState } from '@/lib/agents/agents';
import { QUESTION_CONFLICT_TEXT } from '@/lib/common/errors';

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
  const actions = useQuestionActions(question);
  const { answer, busy, dismiss } = actions;
  const [text, setText] = useState('');
  const asker = agents.data?.find((a) => a.id === question.askedByAgentId);
  const askerState = asker ? agentState(asker, now) : null;

  const send = (value: string) => actions.send(value, () => setText(''));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send(text);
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
          {asker && <AgentDot agent={asker} now={now} />}
          {askerName} is waiting for your answer
        </h2>
        <span className="text-[13px] text-purple-text">asked <RelativeTime iso={question.createdAt} now={now} />
        </span>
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
        <Label htmlFor={`question-${question.id}-answer`} className="sr-only">
          Your answer
        </Label>
        <Input
          id={`question-${question.id}-answer`}
          type="text"
          className="min-w-0 flex-[1_1_260px] border-purple-option px-3 py-[9px]"
          maxLength={10000}
          placeholder="Or write your own answer"
          value={text}
          autoFocus={autoFocus}
          onChange={(e) => setText(e.target.value)}
        />
        <Button type="submit" variant="purple" className="min-h-10 px-4" disabled={busy || !text.trim()}>
          {answer.isPending ? 'Sending...' : 'Send'}
        </Button>
      </form>
      <MutationError error={answer.error} conflict={QUESTION_CONFLICT_TEXT} />
      <div className="flex flex-wrap items-center gap-3 text-[13px]">
        <Button variant="link" className="text-muted" disabled={busy} onClick={() => dismiss.ask()}>
          Dismiss
        </Button>
        {offline && <span className="text-muted">Agent offline; it will see the answer on its next get_task.</span>}
      </div>
      <DismissQuestionDialog question={question} actions={actions} />
    </section>
  );
}
