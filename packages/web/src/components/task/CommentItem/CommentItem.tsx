import type { AuthMe, Comment } from '@awm/shared';
import { useState } from 'react';
import { useDeleteComment, useEditComment, useMe, useToggleCommentReaction } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { MarkdownText } from '@/components/common/MarkdownText';
import { RelativeTime } from '@/components/common/RelativeTime';
import { CommentComposer } from '@/components/task/CommentComposer';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ReactionBar } from '@/components/ui/ReactionBar';
import { Tip } from '@/components/ui/Tooltip';
import { useConfirm } from '@/hooks/useConfirm';
import { absoluteTime } from '@/lib/format';
import { cn } from '@/lib/utils';

/** DOM id of a comment (the `#comment-<id>` deep link target). */
export const commentAnchorId = (id: string) => `comment-${id}`;

/** Name shown for the author: the agent, the named user, or "You (UI)" for the anonymous local owner. */
export function commentAuthorName(c: Pick<Comment, 'agentId' | 'agentName' | 'userName'>): string {
  return c.agentName ?? c.userName ?? (c.agentId ? 'Agent' : 'You (UI)');
}

/**
 * What the viewer may do with a comment. Own = written by the same named user, or by the anonymous local owner when
 * nobody is signed in (agent comments are never own). Admins (and the anonymous local owner) may also delete any comment; viewers change nothing.
 */
export function commentPermissions(
  c: Pick<Comment, 'agentId' | 'userId'>,
  me: AuthMe | undefined,
): { canEdit: boolean; canDelete: boolean } {
  if (!me || me.user?.role === 'viewer') return { canEdit: false, canDelete: false };
  const meId = me.user?.id ?? null;
  const own = c.agentId === null && c.userId === meId;
  return { canEdit: own, canDelete: own || me.user === null || me.user.role === 'admin' };
}

export interface CommentItemProps {
  comment: Comment;
  projectId: string;
  taskId: string;
  now: number;
  /** No Edit / Delete (trashed task, time travel). */
  readOnly?: boolean;
  /** Marks the comment a `#comment-<id>` link points at. */
  highlighted?: boolean;
  /** Rendered as a reply (indented under its thread root; agent replies get a marker). */
  reply?: boolean;
  /** Shows a "Reply" action (top-level comments of a writable thread). */
  onReply?: () => void;
}

/** One comment: author, time, "edited" note, the Markdown body with its mentions highlighted, Edit / Delete. */
export function CommentItem({
  comment,
  projectId,
  taskId,
  now,
  readOnly = false,
  highlighted = false,
  reply = false,
  onReply,
}: CommentItemProps) {
  const me = useMe();
  const edit = useEditComment(taskId);
  const del = useDeleteComment(taskId);
  const react = useToggleCommentReaction(taskId);
  const confirm = useConfirm();
  const [editing, setEditing] = useState(false);
  const id = commentAnchorId(comment.id);

  if (comment.deletedAt !== null) {
    return (
      <li id={id} className={cn('px-4 py-2.5 text-sm italic text-muted', reply && 'pl-10')}>
        Comment deleted <RelativeTime iso={comment.deletedAt} now={now} className="not-italic" />
      </li>
    );
  }

  const { canEdit, canDelete } = readOnly ? { canEdit: false, canDelete: false } : commentPermissions(comment, me.data);
  const author = commentAuthorName(comment);
  const kind = comment.agentId ? 'agent' : 'user';
  const agentReply = reply && comment.agentId !== null;
  const canReact = !readOnly && !!me.data && me.data.user?.role !== 'viewer';

  return (
    <li
      id={id}
      className={cn(
        'flex flex-col gap-1.5 px-4 py-3',
        reply && 'pl-10',
        agentReply && 'border-l-[3px] border-purple-border',
        highlighted && 'bg-accent-bg',
      )}
      data-reply={reply || undefined}
      data-agent-reply={agentReply || undefined}
      {...(highlighted ? { 'aria-current': 'location' as const } : {})}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
        <span className="rounded bg-chip px-1 font-mono text-[11px] uppercase">{kind}</span>
        <span className="text-[13px] font-semibold text-fg">{author}</span>
        <RelativeTime iso={comment.createdAt} now={now} />
        {agentReply && <Badge tone="purple">agent reply</Badge>}
        {comment.editedAt && (
          <Tip content={`Edited ${absoluteTime(comment.editedAt)}`}>
            <span>(edited)</span>
          </Tip>
        )}
        {!editing && (canEdit || canDelete || onReply) && (
          <span className="ml-auto flex items-center gap-3">
            {onReply && (
              <Button variant="link" onClick={onReply}>
                Reply
              </Button>
            )}
            {canEdit && (
              <Button variant="link" onClick={() => setEditing(true)}>
                Edit
              </Button>
            )}
            {canDelete && (
              <Button variant="link" className="text-red-text" onClick={() => confirm.ask()}>
                Delete
              </Button>
            )}
          </span>
        )}
      </div>
      {editing ? (
        <CommentComposer
          projectId={projectId}
          idPrefix="comment-edit"
          initial={comment.body}
          submitLabel="Save"
          pending={edit.isPending}
          error={edit.error}
          autoFocus
          onCancel={() => {
            edit.reset();
            setEditing(false);
          }}
          onSubmit={(body) => edit.mutate({ id: comment.id, body }, { onSuccess: () => setEditing(false) })}
        />
      ) : (
        <div className="text-sm text-fg-body">
          <MarkdownText source={comment.body} mentions={comment.mentions} />
        </div>
      )}
      <ReactionBar
        className="self-start"
        label={`Reactions to ${author}'s comment`}
        reactions={comment.reactions}
        pending={react.isPending}
        onToggle={canReact ? (emoji) => react.mutate({ id: comment.id, emoji }) : undefined}
      />
      <ConfirmDialog
        {...confirm.dialogProps}
        title="Delete this comment?"
        confirmLabel="Delete"
        pendingLabel="Deleting..."
        danger
        mutation={del}
        onConfirm={() => del.mutate(comment.id, { onSuccess: confirm.close })}
      >
        The text is removed for everyone; a "Comment deleted" note stays in its place.
      </ConfirmDialog>
    </li>
  );
}
