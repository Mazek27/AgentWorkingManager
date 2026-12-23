import type { Question } from '@awm/shared';
import type { FormEvent } from 'react';
import { useState } from 'react';
import { useProjectAgents } from '@/api/queries';
import { AgentDot } from '@/components/common/AgentDot';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { OptionButtons } from '@/components/inbox/OptionButtons';
import { DismissQuestionDialog } from '@/components/questions/DismissQuestionDialog';
import { GrantOption } from '@/components/questions/GrantOption';
import { ProvisionalBadge } from '@/components/questions/ProvisionalBadge';
import { useQuestionActions } from '@/components/questions/useQuestionActions';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Label } from '@/components/ui/Label';
import { useTick } from '@/hooks/useTick';
import { agentState } from '@/lib/agents/agents';
import { QUESTION_CONFLICT_TEXT } from '@/lib/common/errors';
import { composeAnswer, provisionalButtonLabel } from '@/lib/inbox/inbox';
import { QUESTION_KIND_LABELS, QUESTION_KIND_TONES, questionKind } from '@/lib/questions/kind';

/**
 * An open question to the human, as the task-page question card (spec 3.6): 3px purple stripe, meta line (agent, "asked ...", kind chip),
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
  // A provisional decision: options pick instead of sending, the recommended one preselected.
  const pending = question.provisional === 'pending';
  const [option, setOption] = useState<string | null>(pending ? question.recommended : null);
  const draft = composeAnswer(option, text);
  const asker = agents.data?.find((a) => a.id === question.askedByAgentId);
  const askerState = asker ? agentState(asker, now) : null;

  const send = (value: string) => actions.send(value, () => setText(''));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send(draft);
  };
  const offline = askerState && askerState !== 'live';
  const kind = questionKind(question);
  const askerName = asker?.name ?? question.askedByName ?? 'An agent';
  return (
    <section
      aria-label={`Question from ${askerName}`}
      className="relative flex flex-col gap-2 overflow-hidden rounded-card border border-line bg-surface py-3.5 pl-[19px] pr-4"
    >
      <div aria-hidden="true" className="absolute inset-y-0 left-0 w-[3px] bg-purple" />
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        {asker && <AgentDot agent={asker} now={now} />}
        <b className="font-semibold text-fg">{askerName}</b>
        <span>
          asked <RelativeTime iso={question.createdAt} now={now} />
        </span>
        {kind && <Badge tone={QUESTION_KIND_TONES[kind]}>{QUESTION_KIND_LABELS[kind]}</Badge>}
        {pending && <ProvisionalBadge />}
      </div>
      {subtaskTitle && <p className="text-[13px] text-muted">on subtask &ldquo;{subtaskTitle}&rdquo;</p>}
      <p className="whitespace-pre-wrap break-words text-sm font-semibold leading-5">{question.question}</p>
      {question.ifNoAnswer && (
        <p className="whitespace-pre-wrap break-words text-[13px] text-fg-body">If no answer: {question.ifNoAnswer}</p>
      )}
      {pending && question.options && (
        <OptionButtons
          options={question.options}
          selected={option}
          recommended={question.recommended}
          onSelect={setOption}
        />
      )}
      {!pending && question.options && question.options.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {question.options.map((o) => (
            <Button key={o} type="button" disabled={busy} onClick={() => send(o)}>
              {o}
              {o === question.recommended && <Badge className="ml-1.5">recommended</Badge>}
            </Button>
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
          placeholder={pending ? 'Add a note (optional)' : 'Or write your own answer'}
          value={text}
          autoFocus={autoFocus}
          onChange={(e) => setText(e.target.value)}
        />
        <Button type="submit" variant="purple" className="min-h-10 px-4" disabled={busy || !draft}>
          {answer.isPending ? 'Sending...' : pending ? provisionalButtonLabel(question.recommended, draft) : 'Send'}
        </Button>
      </form>
      <GrantOption question={question} actions={actions} />
      <MutationError error={answer.error} conflict={QUESTION_CONFLICT_TEXT} />
      <div className="flex flex-wrap items-center gap-3 text-[13px]">
        {!pending && (
          <Button variant="link" className="text-muted" disabled={busy} onClick={() => dismiss.ask()}>
            Dismiss
          </Button>
        )}
        {offline && <span className="text-muted">Agent offline; it will see the answer on its next get_task.</span>}
      </div>
      <DismissQuestionDialog question={question} actions={actions} />
    </section>
  );
}
