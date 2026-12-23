import { RETURN_COMMENT_MAX } from '@awm/shared';
import { type FormEvent, useState } from 'react';
import { useRateHandoff, useReturnTask } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { MessageActions } from '@/components/common/MessageActions';
import { MutationError } from '@/components/common/MutationError';
import type { HandoffView } from '@/components/task/HandoffCard';
import { Button } from '@/components/ui/Button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import { Textarea } from '@/components/ui/Textarea';
import { taskPath } from '@/lib/nav/hrefs';
import { handoffMarkdown } from '@/lib/tasks/handoffMarkdown';

/** "Send back to agent": the review gate's send-back (`POST /api/tasks/:id/return`) as a shortcut under the handoff. */
function SendBackShortcut({ task }: { task: Pick<TaskDetail, 'id' | 'projectId' | 'assignedAgent'> }) {
  const sendBack = useReturnTask();
  const [open, setOpen] = useState(false);
  const [comment, setComment] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = comment.trim();
    if (!text) return;
    sendBack.mutate(
      { id: task.id, projectId: task.projectId, comment: text },
      {
        onSuccess: () => {
          setOpen(false);
          setComment('');
        },
      },
    );
  };
  const agent = task.assignedAgent?.name;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="xs">
          Send back to agent
        </Button>
      </PopoverTrigger>
      <PopoverContent>
        <form onSubmit={submit} className="flex w-72 flex-col gap-2 p-2" aria-label="Send back to agent">
          <label htmlFor={`handoff-sendback-${task.id}`} className="text-xs font-medium text-muted">
            What needs another pass?{agent ? ` ${agent} gets it as a message.` : ''}
          </label>
          <Textarea
            id={`handoff-sendback-${task.id}`}
            rows={3}
            maxLength={RETURN_COMMENT_MAX}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
          />
          <MutationError error={sendBack.error} />
          <div className="flex justify-end">
            <Button type="submit" variant="primary" size="sm" disabled={!comment.trim() || sendBack.isPending}>
              Send back
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Actions under a task's handoff: copy as Markdown, copy link, rate it (thumbs with reasons, stored as handoff feedback)
 * and, while the task waits in review, "Send back to agent". Renders nothing for a task without a handoff.
 * While an `earlier` handoff is shown it copies that one; rating and send back belong to the latest only.
 */
export function HandoffActions({
  task,
  earlier,
  versions,
}: {
  task: Pick<TaskDetail, 'id' | 'projectId' | 'status' | 'summary' | 'handoffFeedback' | 'assignedAgent'>;
} & HandoffView) {
  const rate = useRateHandoff();
  if (!task.summary) return null;
  return (
    <>
      <MessageActions
        label="Handoff actions"
        markdown={handoffMarkdown(earlier ?? task.summary)}
        versions={versions}
        href={`${taskPath(task.projectId, task.id)}#handoff`}
        feedback={
          earlier
            ? undefined
            : {
                value: task.handoffFeedback ?? null,
                pending: rate.isPending,
                onRate: (rating) => rate.mutate({ id: task.id, projectId: task.projectId, rating }),
              }
        }
        extra={!earlier && task.status === 'in_review' ? <SendBackShortcut task={task} /> : undefined}
      />
      <MutationError error={rate.error} />
    </>
  );
}
