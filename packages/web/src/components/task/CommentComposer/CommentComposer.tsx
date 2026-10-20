import { COMMENT_BODY_MAX, type Mentionable } from '@awm/shared';
import { type KeyboardEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useMentionables } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/Popover';
import { Textarea } from '@/components/ui/Textarea';
import { activeMentionQuery, filterMentionables, insertMention } from '@/lib/comments/mentions';
import { cn } from '@/lib/utils';

/** The character counter shows from this share of the limit on. */
const COUNTER_FROM = 0.8;

export interface CommentComposerProps {
  projectId: string;
  /** Text to start from (edit mode). */
  initial?: string;
  /** "Comment" / "Save". */
  submitLabel: string;
  pending?: boolean;
  error?: unknown;
  /** Called with the trimmed body; the caller clears / closes the composer on success. */
  onSubmit: (body: string) => void;
  /** Shows a Cancel button (edit mode). */
  onCancel?: () => void;
  autoFocus?: boolean;
  /** Prefix of the element ids (several composers on a page). */
  idPrefix?: string;
}

/** Whether the body can be sent: not blank, within `COMMENT_BODY_MAX`. */
export function canSubmitComment(body: string): boolean {
  return body.trim().length > 0 && body.length <= COMMENT_BODY_MAX;
}

function MentionOption({ m, id, active, onPick }: { m: Mentionable; id: string; active: boolean; onPick: () => void }) {
  return (
    <button
      type="button"
      role="option"
      id={id}
      aria-selected={active}
      tabIndex={-1}
      // Keep the focus in the textarea (and the caret where it is) while picking.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPick}
      className={cn(
        'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm',
        active ? 'bg-chip text-fg' : 'text-fg-body hover:bg-bg',
      )}
    >
      <span className="shrink-0 rounded bg-chip px-1 font-mono text-[11px] uppercase text-muted">{m.kind}</span>
      <span className="min-w-0 truncate font-medium">{m.name}</span>
      {m.detail && <span className="ml-auto shrink-0 text-xs text-muted">{m.detail}</span>}
    </button>
  );
}

/**
 * Comment text field with `@` suggestions: typing `@` + letters opens a list of the project's users and agents under
 * the field (combobox: ArrowUp/Down move, Enter/Tab or a click insert `@name `, Esc closes). A "Comment" / "Save"
 * button sends the text; there is no keyboard shortcut for sending.
 */
export function CommentComposer({
  projectId,
  initial = '',
  submitLabel,
  pending = false,
  error,
  onSubmit,
  onCancel,
  autoFocus = false,
  idPrefix = 'comment',
}: CommentComposerProps) {
  const uid = useId();
  const baseId = `${idPrefix}-${uid.replace(/:/g, '')}`;
  const [text, setText] = useState(initial);
  const [caret, setCaret] = useState(initial.length);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const ref = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const mentionables = useMentionables(projectId);

  const mention = activeMentionQuery(text, caret);
  const query = mention?.query ?? null;
  const options = useMemo(
    () => (query === null ? [] : filterMentionables(mentionables.data ?? [], query)),
    [query, mentionables.data],
  );
  const open = mention !== null && options.length > 0 && dismissedAt !== mention.start;
  const active = Math.min(activeIndex, Math.max(options.length - 1, 0));

  useLayoutEffect(() => {
    const pos = pendingCaret.current;
    if (pos === null || !ref.current) return;
    pendingCaret.current = null;
    ref.current.setSelectionRange(pos, pos);
  }, [text]);

  const pick = (m: Mentionable) => {
    if (!mention) return;
    const next = insertMention(text, mention.start, caret, m.name);
    pendingCaret.current = next.caret;
    setText(next.text);
    setCaret(next.caret);
    ref.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!open || !mention) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((active + step + options.length) % options.length);
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      pick(options[active]!);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setDismissedAt(mention.start);
    }
  };

  const length = text.length;
  const valid = canSubmitComment(text);
  const showCounter = length >= COMMENT_BODY_MAX * COUNTER_FROM;
  const fieldId = `${baseId}-text`;
  const listId = `${baseId}-list`;

  return (
    <form
      className="flex w-full flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid && !pending) onSubmit(text.trim());
      }}
    >
      <label htmlFor={fieldId} className="sr-only">
        {initial ? 'Edit comment' : 'Add a comment'}
      </label>
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (!next && mention) setDismissedAt(mention.start);
        }}
      >
        <PopoverAnchor asChild>
          <Textarea
            ref={ref}
            id={fieldId}
            rows={3}
            value={text}
            autoFocus={autoFocus}
            placeholder="Write a comment. Type @ to mention a user or an agent."
            disabled={pending}
            role="combobox"
            aria-expanded={open}
            aria-autocomplete="list"
            aria-controls={listId}
            {...(open ? { 'aria-activedescendant': `${baseId}-opt-${active}` } : {})}
            className="w-full resize-y"
            onChange={(e) => {
              setText(e.target.value);
              setCaret(e.target.selectionStart);
              setActiveIndex(0);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onKeyDown={onKeyDown}
          />
        </PopoverAnchor>
        <PopoverContent
          id={listId}
          role="listbox"
          aria-label="Mention suggestions"
          // The focus stays in the textarea.
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          className="max-h-60 w-[min(22rem,calc(100vw-2rem))] overflow-y-auto"
        >
          {options.map((m, i) => (
            <MentionOption
              key={`${m.kind}-${m.id}`}
              m={m}
              id={`${baseId}-opt-${i}`}
              active={i === active}
              onPick={() => pick(m)}
            />
          ))}
        </PopoverContent>
      </Popover>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {showCounter && (
          <span
            className={cn('mr-auto text-xs', length > COMMENT_BODY_MAX ? 'text-red-text' : 'text-muted')}
            aria-live="polite"
          >
            {length.toLocaleString('en-US')} / {COMMENT_BODY_MAX.toLocaleString('en-US')}
          </span>
        )}
        {onCancel && (
          <Button type="button" disabled={pending} onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button type="submit" variant="primary" disabled={!valid || pending}>
          {pending ? 'Saving...' : submitLabel}
        </Button>
      </div>
      <MutationError error={error} />
    </form>
  );
}
