import type { Comment } from '@awm/shared';
import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router';
import { useAddComment, useCommentPages, useMe } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { CommentComposer } from '@/components/task/CommentComposer';
import { CommentItem, commentAnchorId } from '@/components/task/CommentItem';
import { TaskSection } from '@/components/task/TaskSection';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { useTick } from '@/hooks/useTick';
import { COMMENTS_FIRST_PAGE } from '@/lib/comments/comments';

/** The id in a `#comment-<id>` location hash, or null. */
export function commentIdFromHash(hash: string): string | null {
  const m = /^#comment-(.+)$/.exec(hash);
  return m ? decodeURIComponent(m[1]!) : null;
}

/**
 * Comments of the task, oldest first: the newest ones come with the task detail; "Show older" loads the paged list
 * (newest first, 50 at a time). The composer sits underneath unless the page is read-only or the viewer's role is
 * viewer. A `#comment-<id>` location hash scrolls to that comment and highlights it.
 */
export function CommentsSection({ task, readOnly = false }: { task: TaskDetail; readOnly?: boolean }) {
  const me = useMe();
  const add = useAddComment(task.id);
  const now = useTick();
  const { hash } = useLocation();
  const target = commentIdFromHash(hash);
  const [loadAll, setLoadAll] = useState(false);
  const [composerKey, setComposerKey] = useState(0);
  const pages = useCommentPages(task.id, { first: COMMENTS_FIRST_PAGE, enabled: loadAll });

  const comments: Comment[] = useMemo(() => {
    const loaded = pages.data?.pages.flatMap((p) => p.comments);
    return loaded ? [...loaded].reverse() : task.comments;
  }, [pages.data, task.comments]);
  const hasMore = loadAll ? (pages.hasNextPage ?? false) : task.commentsTotal > task.comments.length;
  const canWrite = !readOnly && me.data?.user?.role !== 'viewer';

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
            {comments.map((c) => (
              <CommentItem
                key={c.id}
                comment={c}
                projectId={task.projectId}
                taskId={task.id}
                now={now}
                readOnly={readOnly}
                highlighted={c.id === target}
              />
            ))}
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
