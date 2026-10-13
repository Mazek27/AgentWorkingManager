import { useState } from 'react';
import { Link } from 'react-router';
import type { Agent, Status } from '@awm/shared';
import { useTask, type QuestionWithProject } from '@/api/queries';
import { answeredOption, composeAnswer } from '@/lib/inbox/inbox';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { AgentDot } from '@/components/common/AgentDot';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { StatusBadge } from '@/components/common/StatusBadge';
import { CheckIcon, QuestionIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import { Button, buttonVariants } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Dot } from '@/components/ui/Dot';
import { Label } from '@/components/ui/Label';
import { Textarea } from '@/components/ui/Textarea';
import { Tip } from '@/components/ui/Tooltip';
import { OptionButtons } from '@/components/inbox/OptionButtons';
import { TaskSummaryCards } from '@/components/inbox/TaskSummaryCards';
import { DismissQuestionDialog } from '@/components/questions/DismissQuestionDialog';
import { useQuestionActions } from '@/components/questions/useQuestionActions';
import { agentState } from '@/lib/agents/agents';
import { QUESTION_CONFLICT_TEXT } from '@/lib/common/errors';
import { taskPath } from '@/lib/nav/hrefs';

/**
 * Right pane of the Inbox: breadcrumb + status chip + "Open task", the asker line, the question, the option
 * buttons (a click picks, again unpicks), the note textarea, Send answer / Skip for now /
 * Dismiss (asks first), then the task summary cards (`useTask`). An answered question renders read-only with its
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
  taskHint: { title: string; status: Status } | undefined;
  now: number;
  /** After a successful answer or dismiss: the page selects the next question. */
  onResolved: () => void;
  onSkip: () => void;
}) {
  const readOnly = question.status !== 'open';
  const task = useTask(question.taskId);
  const actions = useQuestionActions(question);
  const { answer, cancel, busy, dismiss } = actions;
  const [option, setOption] = useState<string | null>(null);
  const [note, setNote] = useState('');

  const options = question.options ?? [];
  const title = task.data?.title ?? taskHint?.title ?? 'Task';
  const status = task.data?.status ?? taskHint?.status;
  const taskHref = taskPath(question.projectId, question.taskId, { focusQuestion: true });
  const askerState = asker ? agentState(asker, now) : null;
  const askerName = asker?.name ?? question.askedByName ?? 'An agent';
  const subtaskTitle = question.subtaskId ? task.data?.subtasks.find((s) => s.id === question.subtaskId)?.title : undefined;
  const text = composeAnswer(option, note);

  const send = () => {
    if (!readOnly) actions.send(text, onResolved);
  };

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
          {task.data?.key && (
            <Badge tone="neutral" mono ring>
              {task.data.key}
            </Badge>
          )}
        </div>
        <Link to={taskHref} className={buttonVariants({ variant: 'link' })}>
          Open task
        </Link>
      </div>

      <div className="flex flex-wrap items-center gap-2" data-testid="question-header-chips">
        {question.status === 'open' && (
          <>
            <Badge tone="purple" semantic icon={<QuestionIcon />}>
              question
            </Badge>
            <span className="ml-auto text-xs text-muted">
              waiting <RelativeTime iso={question.createdAt} now={now} format="compact" tooltip={false} />
            </span>
          </>
        )}
        {question.status === 'answered' && (
          <>
            <Badge tone="green" semantic icon={<CheckIcon />}>
              answered
            </Badge>
            <span className="text-xs text-muted">
              by {question.answeredByAgentId ? 'an agent' : (question.answeredByUserName ?? 'you')} ·{' '}
              <RelativeTime iso={question.answeredAt ?? question.updatedAt} now={now} />
            </span>
          </>
        )}
        {question.status === 'cancelled' && <Badge>cancelled by agent</Badge>}
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2 text-[13px] text-muted">
          {asker ? <AgentDot agent={asker} now={now} emphasis /> : <Dot tone="neutral" />}
          <span>
            <strong className="font-semibold text-fg">{askerName}</strong> asked <RelativeTime iso={question.createdAt} now={now} />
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
          className="flex max-w-[720px] flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          {options.length > 0 && <OptionButtons options={options} selected={option} onSelect={setOption} />}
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
          <MutationError error={answer.error} conflict={QUESTION_CONFLICT_TEXT} />
          <div className="flex flex-wrap items-center gap-2.5">
            <Button type="submit" variant="primary" size="lg" disabled={busy || !text}>
              {answer.isPending ? 'Sending...' : 'Send answer'}
            </Button>
            <Button className="min-h-10 px-4" disabled={busy} onClick={onSkip}>
              Skip for now
            </Button>
            <span className="text-[13px] text-muted">
              {askerState && askerState !== 'live'
                ? 'The agent is offline; it sees the answer on its next call.'
                : 'The agent resumes as soon as you answer.'}
            </span>
            <Tip content="Cancel the question">
              <Button variant="link" className="ml-auto" disabled={busy} onClick={() => dismiss.ask()}>
                {cancel.isPending ? 'Dismissing...' : 'Dismiss'}
              </Button>
            </Tip>
          </div>
        </form>
      )}

      <TaskSummaryCards task={task.data} />
      <DismissQuestionDialog question={question} actions={actions} onResolved={onResolved} />
    </section>
  );
}
