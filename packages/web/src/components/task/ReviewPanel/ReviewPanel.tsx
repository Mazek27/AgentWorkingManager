import { type DodItem, openReviewSubtaskCount, type Project, parsePrUrl, RETURN_COMMENT_MAX } from '@awm/shared';
import type { FormEvent } from 'react';
import { useState } from 'react';
import { useReturnTask, useUpdateTask } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { MutationError } from '@/components/common/MutationError';
import { GateCheckSection } from '@/components/task/GateCheckSection';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Textarea } from '@/components/ui/Textarea';
import { cn } from '@/lib/utils';

export type ReviewDodItem = DodItem & { confirmed: boolean; notApplicable?: string };

/**
 * The Definition-of-Done items of an approval: the project's current list, ticked where the agent's check (recorded
 * when it set `in_review`) confirmed them. Empty while the project has no DoD (or is not loaded yet).
 */
export function reviewDodItems(
  task: Pick<TaskDetail, 'dodCheck'>,
  project?: Pick<Project, 'definitionOfDone'>,
): ReviewDodItem[] {
  const checked = new Map((task.dodCheck?.items ?? []).map((i) => [i.id, i]));
  return (project?.definitionOfDone ?? []).map(({ id, text }) => ({
    id,
    text,
    confirmed: checked.get(id)?.confirmed ?? false,
    notApplicable: checked.get(id)?.notApplicable,
  }));
}

/**
 * The human's review of a task in `in_review` (CONTRACT "Review gate"), on the task page and in the Inbox "To review"
 * tab: the latest gate check (compact: chip + failed gates), the DoD items to tick, "Approve" (`PATCH {status: 'done', dodConfirmed}` = the ticked items) and "Send back"
 * with a comment (`POST /api/tasks/:id/return`: `in_progress`, a note entry and a direct message to the agent).
 * Renders nothing for a task that is not in review. `onResolved` runs after either succeeded.
 */
export function ReviewPanel({
  task,
  project,
  onResolved,
}: {
  task: TaskDetail;
  project?: Project;
  onResolved?: () => void;
}) {
  const update = useUpdateTask();
  const sendBack = useReturnTask();
  const items = reviewDodItems(task, project);
  // The human's changes over the agent's confirmations: derived, so a DoD that loads after the task still prefills.
  const [overrides, setOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const isTicked = (item: ReviewDodItem) => overrides.get(item.id) ?? item.confirmed;
  const [returning, setReturning] = useState(false);
  const [comment, setComment] = useState('');
  if (task.status !== 'in_review') return null;

  const pending = update.isPending || sendBack.isPending;
  const ids = { id: task.id, projectId: task.projectId };
  const toggle = (id: string, on: boolean) => setOverrides((cur) => new Map(cur).set(id, on));
  const approve = () =>
    update.mutate(
      // Without a loaded DoD the server keeps the agent's confirmations.
      {
        ...ids,
        patch: {
          status: 'done',
          ...(items.length > 0 ? { dodConfirmed: items.filter(isTicked).map((i) => i.id) } : {}),
        },
      },
      { onSuccess: () => onResolved?.() },
    );
  const submitReturn = (e: FormEvent) => {
    e.preventDefault();
    const text = comment.trim();
    if (!text) return;
    sendBack.mutate({ ...ids, comment: text }, { onSuccess: () => onResolved?.() });
  };
  const agent = task.assignedAgent?.name;
  const prs = (task.prs ?? []).map(parsePrUrl).filter((pr) => pr !== null);

  return (
    <Card
      as="section"
      aria-labelledby={`review-${task.id}`}
      className="flex flex-col gap-3 border-purple-border bg-purple-panel p-4"
    >
      <div className="flex flex-col gap-1">
        <h2 id={`review-${task.id}`} className="text-base font-semibold text-purple-text">
          Waiting for your review
        </h2>
        <p className="text-sm text-fg-body">
          {agent ? `${agent} finished this task.` : 'This task is finished.'} Approve it to mark it done, or send it
          back with a comment{agent ? ` (${agent} gets it as a message)` : ''}.
        </p>
      </div>
      {prs.length > 0 && (
        <ul className="flex flex-col gap-1 text-sm">
          {prs.map(({ repo, number }) => (
            <li key={`${repo}#${number}`} className="break-words">
              <a
                href={`https://github.com/${repo}/pull/${number}/files`}
                target="_blank"
                rel="noreferrer"
                className="text-accent hover:underline"
              >
                Files changed in {repo}#{number}
              </a>
            </li>
          ))}
        </ul>
      )}
      <GateCheckSection
        check={task.gateCheck}
        project={project}
        compact
        latestCommitSha={task.commits?.at(-1)}
        openReviewCount={openReviewSubtaskCount(task.subtasks)}
      />
      {items.length > 0 && (
        <fieldset className="flex flex-col gap-1.5" disabled={pending}>
          <legend className="mb-1 text-xs font-medium text-muted">Definition of done (tick what you verified)</legend>
          {items.map((item) => (
            <label key={item.id} className="flex cursor-pointer items-start gap-2.5 text-sm">
              <input
                type="checkbox"
                className="mt-0.5 size-4 accent-accent"
                checked={isTicked(item)}
                onChange={(e) => toggle(item.id, e.target.checked)}
              />
              <span className={cn('break-words', !isTicked(item) && !item.notApplicable && 'text-amber-text')}>
                {item.text}
                {!isTicked(item) && item.notApplicable && (
                  <span className="block text-muted">n/a: {item.notApplicable}</span>
                )}
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {returning ? (
        <form onSubmit={submitReturn} className="flex flex-col gap-2" aria-label="Send back">
          <label htmlFor={`review-comment-${task.id}`} className="text-xs font-medium text-muted">
            What needs another pass? (Markdown; added as a note and sent to the agent)
          </label>
          <Textarea
            id={`review-comment-${task.id}`}
            rows={3}
            value={comment}
            maxLength={RETURN_COMMENT_MAX}
            autoFocus
            onChange={(e) => setComment(e.target.value)}
          />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="purple" disabled={pending || comment.trim() === ''}>
              Send back
            </Button>
            <Button type="button" variant="link" disabled={pending} onClick={() => setReturning(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button variant="purple" disabled={pending} onClick={approve}>
            Approve
          </Button>
          <Button variant="ghostPurple" disabled={pending} onClick={() => setReturning(true)}>
            Send back…
          </Button>
        </div>
      )}
      <MutationError error={update.error} prefix="Could not approve: " />
      <MutationError error={sendBack.error} prefix="Could not send it back: " />
    </Card>
  );
}
