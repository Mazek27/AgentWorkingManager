import { HANDOFF_FEEDBACK_COMMENT_MAX, HANDOFF_FEEDBACK_REASONS, type HandoffFeedbackReason } from '@awm/shared';
import { type ReactNode, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import { Textarea } from '@/components/ui/Textarea';
import { Tip } from '@/components/ui/Tooltip';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import { HANDOFF_REASON_LABELS } from '@/lib/tasks/handoffFeedback';
import { cn } from '@/lib/utils';

export interface MessageRating {
  kind: 'up' | 'down';
  reason?: HandoffFeedbackReason;
  comment?: string;
}

export interface MessageFeedback {
  /** The caller's current rating (null = none). */
  value: { kind: 'up' | 'down'; reason: HandoffFeedbackReason | null; comment: string | null } | null;
  /** `null` removes the rating. */
  onRate: (rating: MessageRating | null) => void;
  pending?: boolean;
}

/** Pages through the versions of the message, oldest first. */
export interface MessageVersions {
  /** 0-based position of the shown version; `count - 1` is the latest. */
  index: number;
  count: number;
  onChange: (index: number) => void;
}

/** Make the bar's message container the hover scope: put this on the container (`MessageItem`, `HandoffCard`, ...). */
export const MESSAGE_GROUP_CLASS = 'group/msg';

const barClass =
  'flex flex-wrap items-center gap-1 pt-1 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:transition-opacity [@media(hover:hover)]:group-hover/msg:opacity-100 [@media(hover:hover)]:focus-within:opacity-100 [@media(hover:hover)]:data-[open]:opacity-100';

function FeedbackPanel({ feedback, onDone }: { feedback: MessageFeedback; onDone: () => void }) {
  const [reason, setReason] = useState<HandoffFeedbackReason | null>(feedback.value?.reason ?? null);
  const [comment, setComment] = useState(feedback.value?.comment ?? '');
  const submit = () => {
    feedback.onRate({
      kind: 'down',
      ...(reason ? { reason } : {}),
      ...(reason === 'other' && comment.trim() ? { comment: comment.trim() } : {}),
    });
    onDone();
  };
  return (
    <div className="flex w-64 flex-col gap-2 p-2" role="group" aria-label="Why was it not helpful?">
      <p className="text-xs font-medium text-muted">What was wrong?</p>
      <div className="flex flex-wrap gap-1">
        {HANDOFF_FEEDBACK_REASONS.map((r) => (
          <Button
            key={r}
            type="button"
            variant="ghost"
            size="xs"
            aria-pressed={reason === r}
            onClick={() => setReason(reason === r ? null : r)}
          >
            {HANDOFF_REASON_LABELS[r]}
          </Button>
        ))}
      </div>
      {reason === 'other' && (
        <Textarea
          rows={2}
          maxLength={HANDOFF_FEEDBACK_COMMENT_MAX}
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          aria-label="What was wrong (optional)"
          placeholder="Tell us more (optional)"
        />
      )}
      <div className="flex justify-between gap-2">
        {feedback.value?.kind === 'down' ? (
          <Button
            type="button"
            variant="subtle"
            onClick={() => {
              feedback.onRate(null);
              onDone();
            }}
          >
            Remove rating
          </Button>
        ) : (
          <span />
        )}
        <Button type="button" variant="primary" size="sm" disabled={feedback.pending} onClick={submit}>
          Send
        </Button>
      </div>
    </div>
  );
}

/**
 * The quiet action bar under a message (handoff, note entry, message): copy as Markdown, copy link and, where given,
 * a thumbs up / down with reasons and an `extra` slot (the "Send back" shortcut). Faded on hover-capable devices until
 * the message container (class `group/msg`, `MESSAGE_GROUP_CLASS`) is hovered or anything in the bar has focus; always
 * keyboard reachable. "Copied" is announced through an `aria-live` region. Esc closes the feedback panel (Radix).
 */
export function MessageActions({
  markdown,
  href,
  label = 'Message actions',
  feedback,
  versions,
  extra,
  className,
}: {
  /** Copied by "Copy as Markdown". */
  markdown: string;
  /** App path (resolved against the origin), `#anchor` (against the current page) or absolute URL copied by "Copy link". */
  href?: string;
  label?: string;
  feedback?: MessageFeedback;
  versions?: MessageVersions;
  extra?: ReactNode;
  className?: string;
}) {
  const { copied, copy } = useCopyFeedback();
  const [panelOpen, setPanelOpen] = useState(false);
  const status = copied === 'ok' ? 'Copied' : copied === 'failed' ? 'Copy failed' : '';
  const rated = feedback?.value?.kind ?? null;

  return (
    // biome-ignore lint/a11y/useSemanticElements: a toolbar-like button group, not a fieldset
    <div
      role="group"
      aria-label={label}
      // Stays visible while an earlier version is shown, so the way back is not hidden.
      data-open={panelOpen || (versions && versions.index < versions.count - 1) || undefined}
      className={cn(barClass, className)}
    >
      {versions && (
        <>
          <Button
            type="button"
            variant="icon"
            aria-label="Previous version"
            disabled={versions.index <= 0}
            onClick={() => versions.onChange(versions.index - 1)}
          >
            <Icon name="chevron-down" className="size-3.5 rotate-90" />
          </Button>
          <span className="text-xs text-muted" aria-live="polite">
            {versions.index + 1} / {versions.count}
          </span>
          <Button
            type="button"
            variant="icon"
            aria-label="Next version"
            disabled={versions.index >= versions.count - 1}
            onClick={() => versions.onChange(versions.index + 1)}
          >
            <Icon name="chevron-down" className="size-3.5 -rotate-90" />
          </Button>
        </>
      )}
      <Tip content="Copy as Markdown">
        <Button type="button" variant="icon" aria-label="Copy as Markdown" onClick={() => copy(markdown)}>
          <Icon name="copy" className="size-3.5" />
        </Button>
      </Tip>
      {href !== undefined && (
        <Tip content="Copy link">
          <Button
            type="button"
            variant="icon"
            aria-label="Copy link"
            onClick={() =>
              copy(new URL(href, href.startsWith('#') ? window.location.href : window.location.origin).href)
            }
          >
            <Icon name="external" className="size-3.5" />
          </Button>
        </Tip>
      )}
      {feedback && (
        <>
          <Tip content="Helpful">
            <Button
              type="button"
              variant="icon"
              aria-label="Helpful"
              aria-pressed={rated === 'up'}
              disabled={feedback.pending}
              className={cn(rated === 'up' && 'bg-green-chip text-green-text')}
              onClick={() => feedback.onRate(rated === 'up' ? null : { kind: 'up' })}
            >
              <span aria-hidden>{'\u{1F44D}'}</span>
            </Button>
          </Tip>
          <Popover open={panelOpen} onOpenChange={setPanelOpen}>
            <Tip content="Not helpful">
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="icon"
                  aria-label="Not helpful"
                  aria-pressed={rated === 'down'}
                  className={cn(rated === 'down' && 'bg-red-bg text-red-text')}
                >
                  <span aria-hidden>{'\u{1F44E}'}</span>
                </Button>
              </PopoverTrigger>
            </Tip>
            <PopoverContent>
              <FeedbackPanel feedback={feedback} onDone={() => setPanelOpen(false)} />
            </PopoverContent>
          </Popover>
        </>
      )}
      {extra}
      <span role="status" aria-live="polite" className={cn('text-xs text-muted', !status && 'sr-only')}>
        {status}
      </span>
    </div>
  );
}
