import type { Comment } from '@awm/shared';
import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router';
import { useAddComment, useCommentPages, useMe, useProjectAgents } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { CommentComposer } from '@/components/task/CommentComposer';
import { CommentItem, commentAnchorId } from '@/components/task/CommentItem';
import { TaskSection } from '@/components/task/TaskSection';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { useTick } from '@/hooks/useTick';
import { COMMENTS_FIRST_PAGE } from '@/lib/comments/comments';
import { pendingAgentReplies, threadComments } from '@/lib/comments/threads';

/** The id in a `#comment-<id>` location hash, or null. */
export function commentIdFromHash(hash: string): string | null {
  const m = /^#comment-(.+)$/.exec(hash);
  return m ? decodeURIComponent(m[1]!) : null;
}

/** "main is thinking…" under a thread whose mentioned live agents have not answered yet (live region). */
function ThinkingRow({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  const who = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return (
    <li className="px-4 py-2 pl-10" data-thinking>
      <span role="status" aria-live="polite">
        <Badge tone="purple" semantic dot="purple" dotPulse>
          {who} {names.length === 1 ? 'is' : 'are'} thinking…
        </Badge>
      </span>
    </li>
  );
}

/**
 * Comments of the task, oldest first, as one-level threads (replies indented under their root, a Reply composer
 * under the root; agents mentioned in a thread show a "thinking" row until they comment, while they are live): the newest ones come with the task detail; "Show older" loads the paged list
 * (newest first, 50 at a time). The composer sits underneath unless the page is read-only or the viewer's role is
 * viewer. A `#comment-<id>` location hash scrolls to that comment and highlights it.
 */
export function CommentsSection({ task, readOnly = false }: { task: TaskDetail; readOnly?: boolean }) {
  const me = useMe();
  const add = useAddComment(task.id);
  const addReply = useAddComment(task.id);
  const now = useTick();
  const { hash } = useLocation();
  const target = commentIdFromHash(hash);
  const [loadAll, setLoadAll] = useState(false);
  const [composerKey, setComposerKey] = useState(0);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const agents = useProjectAgents(task.projectId);
  const pages = useCommentPages(task.id, { first: COMMENTS_FIRST_PAGE, enabled: loadAll });

  const comments: Comment[] = useMemo(() => {
    const loaded = pages.data?.pages.flatMap((p) => p.comments);
    return loaded ? [...loaded].reverse() : task.comments;
  }, [pages.data, task.comments]);
  const hasMore = loadAll ? (pages.hasNextPage ?? false) : task.commentsTotal > task.comments.length;
  const canWrite = !readOnly && me.data?.user?.role !== 'viewer';
  const threads = useMemo(() => threadComments(comments), [comments]);

  // A link to a comment that is not loaded yet: load the list once.
  const targetShown = target !== null && comments.some((c) => c.id === target);
  useEffect(() => {
    if (target && !targetShown && !loadAll && hasMore) setLoadAll(true);
  }, [target, targetShown, loadAll, hasMore]);
  useEffect(() => {
    if (target && targetShown) document.getElementById(commentAnchorId(target))?.scrollIntoView({ block: 'center' });
  }, [target, targetShown]);

  return (
    <TaskSection
      headingId="comments-heading"
      title={
        <>
          Comments <span className="font-normal text-muted">· {task.commentsTotal}</span>
        </>
      }
    >
      {hasMore && (
        <div>
          <Button
            variant="link"
            disabled={pages.isFetchingNextPage || (loadAll && pages.isFetching && !pages.data)}
            onClick={() => (loadAll ? void pages.fetchNextPage() : setLoadAll(true))}
          >
            {pages.isFetchingNextPage || (loadAll && !pages.data) ? 'Loading...' : 'Show older'}
          </Button>
        </div>
      )}
      {comments.length > 0 ? (
        <Card className="overflow-hidden text-sm">
          <ul className="divide-y divide-divider">
            {threads.map((t) => {
              const thinking = readOnly
                ? []
                : pendingAgentReplies(t, comments, agents.data ?? [], now).map((p) => p.name);
              const canReply = canWrite && !t.orphan && t.root.deletedAt === null;
              return (
                <li key={t.root.id}>
                  <ul className="divide-y divide-divider" aria-label={`Thread of ${t.replies.length + 1} comments`}>
                    <CommentItem
                      comment={t.root}
                      projectId={task.projectId}
                      taskId={task.id}
                      now={now}
                      readOnly={readOnly}
                      highlighted={t.root.id === target}
                      reply={t.orphan}
                      onReply={canReply ? () => setReplyTo(t.root.id) : undefined}
                    />
                    {t.replies.map((r) => (
                      <CommentItem
                        key={r.id}
                        comment={r}
                        projectId={task.projectId}
                        taskId={task.id}
                        now={now}
                        readOnly={readOnly}
                        highlighted={r.id === target}
                        reply
                      />
                    ))}
                    <ThinkingRow names={thinking} />
                    {canReply && replyTo === t.root.id && (
                      <li className="px-4 py-3 pl-10">
                        <CommentComposer
                          projectId={task.projectId}
                          idPrefix={`comment-reply-${t.root.id}`}
                          submitLabel="Reply"
                          pending={addReply.isPending}
                          error={addReply.error}
                          autoFocus
                          onCancel={() => {
                            addReply.reset();
                            setReplyTo(null);
                          }}
                          onSubmit={(body) =>
                            addReply.mutate({ body, parentCommentId: t.root.id }, { onSuccess: () => setReplyTo(null) })
                          }
                        />
                      </li>
                    )}
                  </ul>
                </li>
              );
            })}
          </ul>
        </Card>
      ) : (
        <p className="text-sm text-muted">No comments yet.</p>
      )}
      {pages.error && (
        <p role="alert" className="text-sm text-red-text">
          Could not load older comments.
        </p>
      )}
      {canWrite && (
        <CommentComposer
          key={composerKey}
          projectId={task.projectId}
          idPrefix="comment-new"
          submitLabel="Comment"
          pending={add.isPending}
          error={add.error}
          onSubmit={(body) => add.mutate({ body }, { onSuccess: () => setComposerKey((k) => k + 1) })}
        />
      )}
    </TaskSection>
  );
}
