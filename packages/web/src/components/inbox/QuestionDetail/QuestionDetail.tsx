import type { Agent, Status } from '@awm/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { type QuestionWithProject, useTask } from '@/api/queries';
import { AgentDot } from '@/components/common/AgentDot';
import { CheckIcon, QuestionIcon } from '@/components/common/BadgeIcons';
import { Breadcrumb } from '@/components/common/Breadcrumb';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { StatusBadge } from '@/components/common/StatusBadge';
import { LatestNoteCard } from '@/components/inbox/LatestNoteCard';
import { OptionButtons } from '@/components/inbox/OptionButtons';
import { SubtaskProgressCard } from '@/components/inbox/SubtaskProgressCard';
import { TaskChipsCard } from '@/components/inbox/TaskChipsCard';
import { DismissQuestionDialog } from '@/components/questions/DismissQuestionDialog';
import { GrantOption } from '@/components/questions/GrantOption';
import { ProvisionalBadge } from '@/components/questions/ProvisionalBadge';
import { useQuestionActions } from '@/components/questions/useQuestionActions';
import { Badge } from '@/components/ui/Badge';
import { Button, buttonVariants } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Dot } from '@/components/ui/Dot';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { Icon } from '@/components/ui/Icon';
import { Label } from '@/components/ui/Label';
import { Textarea } from '@/components/ui/Textarea';
import { Tip } from '@/components/ui/Tooltip';
import { agentState } from '@/lib/agents/agents';
import { QUESTION_CONFLICT_TEXT } from '@/lib/common/errors';
import { answeredOption, composeAnswer, provisionalButtonLabel } from '@/lib/inbox/inbox';
import { taskPath } from '@/lib/nav/hrefs';
import { QUESTION_KIND_LABELS, QUESTION_KIND_TONES, questionKind } from '@/lib/questions/kind';

/**
 * Right pane of the Inbox: breadcrumb + status chip + "Open task", the state chips (question / answered + the kind chip), the asker line, the question, the option
 * buttons (a click picks, again unpicks), the note textarea, Send / Skip /
 * Cancel the question (asks first), then the task summary cards (`useTask`). An answered question renders read-only with its
 * answer. Mount with `key={question.id}` so the draft resets per question.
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
  taskHint: { title: string; status?: Status } | undefined;
  now: number;
  /** After a successful answer or dismiss: the page selects the next question. */
  onResolved: () => void;
  onSkip: () => void;
}) {
  const pending = question.provisional === 'pending';
  const readOnly = question.status !== 'open' && !pending;
  const task = useTask(question.taskId);
  const actions = useQuestionActions(question);
  const { answer, cancel, busy, dismiss } = actions;
  const [option, setOption] = useState<string | null>(pending ? question.recommended : null);
  const [note, setNote] = useState('');

  const options = question.options ?? [];
  const title = task.data?.title ?? taskHint?.title ?? 'Task';
  const status = task.data?.status ?? taskHint?.status;
  const taskHref = taskPath(question.projectId, question.taskId, { focusQuestion: true });
  const askerState = asker ? agentState(asker, now) : null;
  const askerName = asker?.name ?? question.askedByName ?? 'An agent';
  const subtaskTitle = question.subtaskId
    ? task.data?.subtasks.find((s) => s.id === question.subtaskId)?.title
    : undefined;
  const text = composeAnswer(option, note);
  const kind = questionKind(question);
  const kindChip = kind && <Badge tone={QUESTION_KIND_TONES[kind]}>{QUESTION_KIND_LABELS[kind]}</Badge>;

  const send = () => {
    if (!readOnly) actions.send(text, onResolved);
  };

  return (
    <section
      aria-label="Selected question"
      className="flex min-w-0 flex-[2_1_520px] flex-col gap-5 px-5 py-6 md:px-8 md:py-7"
    >
      <div className="flex items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
          <Breadcrumb
            items={[
              { label: question.projectName, to: `/projects/${question.projectId}` },
              ...(task.data?.key ? [{ label: task.data.key, to: taskHref, mono: true }] : []),
              { label: <span className="font-semibold text-fg">{title}</span> },
            ]}
          />
          {status && <StatusBadge status={status} />}
        </div>
        <Tip content="Open task">
          <Link
            to={taskHref}
            aria-label="Open task"
            className={buttonVariants({ size: 'sm', className: 'shrink-0 px-[7px] text-muted hover:text-fg' })}
          >
            <Icon name="external" className="size-3.5" />
          </Link>
        </Tip>
      </div>

      <div className="flex max-w-[640px] flex-wrap items-center gap-2" data-testid="question-header-chips">
        {question.status === 'open' && (
          <>
            <Badge tone="purple" semantic icon={<QuestionIcon />}>
              question
            </Badge>
            {kindChip}
            <span className="ml-auto text-xs text-muted">
              waiting <RelativeTime iso={question.createdAt} now={now} format="compact" tooltip={false} />
            </span>
          </>
        )}
        {pending && (
          <>
            <ProvisionalBadge />
            {kindChip}
          </>
        )}
        {question.status === 'answered' && !pending && (
          <>
            <Badge tone="green" semantic icon={<CheckIcon />}>
              answered
            </Badge>
            {kindChip}
            <span className="text-xs text-muted">
              by {question.answeredByAgentId ? 'an agent' : (question.answeredByUserName ?? 'you')} ·{' '}
              <RelativeTime iso={question.answeredAt ?? question.updatedAt} now={now} />
            </span>
          </>
        )}
        {question.status === 'cancelled' && (
          <>
            <Badge>cancelled by agent</Badge>
            {kindChip}
          </>
        )}
      </div>
      {question.status === 'cancelled' && question.cancelReason && (
        <p className="max-w-[640px] whitespace-pre-wrap break-words text-fg-body">Reason: {question.cancelReason}</p>
      )}

      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2 text-[13px] text-muted">
          {asker ? <AgentDot agent={asker} now={now} emphasis /> : <Dot tone="neutral" />}
          <span>
            <strong className="font-semibold text-fg">{askerName}</strong> asked{' '}
            <RelativeTime iso={question.createdAt} now={now} />
            {question.status === 'open' ? ' and is waiting' : ''}
          </span>
        </div>
        <h2 className="max-w-[640px] whitespace-pre-wrap break-words text-[22px] font-semibold leading-[1.3]">
          {question.question}
        </h2>
        {subtaskTitle && <p className="max-w-[640px] text-fg-body">On subtask “{subtaskTitle}”.</p>}
        {!readOnly && question.ifNoAnswer && (
          <p className="max-w-[640px] whitespace-pre-wrap break-words text-fg-body">
            If no answer: {question.ifNoAnswer}
          </p>
        )}
      </div>

      {readOnly ? (
        <div className="flex max-w-[640px] flex-col gap-2">
          {options.length > 0 && (
            <OptionButtons
              options={options}
              selected={answeredOption(options, question.answer)}
              onSelect={() => {}}
              readOnly
            />
          )}
          <Card className="flex flex-col gap-2 px-4 py-3.5">
            <Eyebrow as="div">
              Answer · {question.answeredByAgentId ? 'an agent' : (question.answeredByUserName ?? 'you')} ·{' '}
              <RelativeTime iso={question.answeredAt ?? question.updatedAt} now={now} />
            </Eyebrow>
            <p className="whitespace-pre-wrap break-words">{question.answer}</p>
          </Card>
        </div>
      ) : (
        <form
          className="flex max-w-[640px] flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          {options.length > 0 && (
            <OptionButtons
              options={options}
              selected={option}
              recommended={question.recommended}
              onSelect={setOption}
            />
          )}
          <Label variant="strong" htmlFor="inbox-note" className="mt-1.5">
            {options.length > 0 ? 'Add a note to your answer (optional)' : 'Your answer'}
          </Label>
          <Textarea
            id="inbox-note"
            rows={3}
            maxLength={10000}
            className="resize-y rounded-board px-3 py-2.5"
            placeholder={options.length > 0 ? 'Anything the agent should know' : 'Type your answer'}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <GrantOption question={question} actions={actions} />
          <MutationError error={answer.error} conflict={QUESTION_CONFLICT_TEXT} />
          <div className="flex flex-wrap items-center gap-2.5">
            <Tip
              content={
                pending
                  ? 'The agent already went on with the recommended option.'
                  : askerState && askerState !== 'live'
                    ? 'The agent is offline; it sees the answer on its next call.'
                    : 'The agent resumes as soon as you answer.'
              }
            >
              <span className="inline-flex">
                <Button type="submit" variant="primary" size="sm" disabled={busy || !text}>
                  {answer.isPending
                    ? 'Sending...'
                    : pending
                      ? provisionalButtonLabel(question.recommended, text)
                      : 'Send'}
                </Button>
              </span>
            </Tip>
            <Button size="sm" disabled={busy} onClick={onSkip}>
              Skip
            </Button>
            {!pending && (
              <Button variant="link" className="ml-auto" disabled={busy} onClick={() => dismiss.ask()}>
                {cancel.isPending ? 'Cancelling...' : 'Cancel the question'}
              </Button>
            )}
          </div>
        </form>
      )}

      {task.data && (
        <div className="grid max-w-[640px] grid-cols-[repeat(auto-fit,minmax(min(280px,100%),1fr))] gap-3.5">
          <TaskChipsCard task={task.data} />
          <SubtaskProgressCard task={task.data} />
          <LatestNoteCard task={task.data} className="col-span-full" />
        </div>
      )}
      <DismissQuestionDialog question={question} actions={actions} onResolved={onResolved} />
    </section>
  );
}
