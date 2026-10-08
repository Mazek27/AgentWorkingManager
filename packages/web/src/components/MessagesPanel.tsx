import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { MESSAGE_TEXT_MAX, type Agent, type Message } from '@awm/shared';
import { usePostMessage, useProjectMessages } from '../api/queries';
import { useTick } from '../hooks/useTick';
import { timeAgo } from '../lib/format';
import { isOwnMessage, messageRecipient, messageSender, recipientLabel, recipientOrder } from '../lib/notes';
import { btnPrimary, input } from '../lib/ui';
import { EmptyState, Loading } from './EmptyState';

/** Characters left at which the counter appears. */
const COUNTER_FROM = 200;

/** Field label of the composer (`12px / 600 / fg-body`). */
const fieldLabel = 'text-xs font-semibold text-fg-body';

/**
 * One message: `<strong>main</strong> to everyone · 1h ago` over the text. The human's own messages
 * (`fromAgentId` null) are labelled "You" and sit in a canvas-coloured bubble.
 */
export function MessageItem({ message, now }: { message: Message; now: number }) {
  const own = isOwnMessage(message);
  return (
    <li className={`flex flex-col gap-0.5 ${own ? 'rounded-board bg-bg px-3 py-2.5' : ''}`} data-own={own || undefined}>
      <span className="flex justify-between gap-2 text-[13px]">
        <span className="min-w-0 truncate">
          <strong className="font-semibold">{messageSender(message)}</strong>{' '}
          <span className="text-muted">{messageRecipient(message)}</span>
        </span>
        <span className="shrink-0 text-muted">{timeAgo(message.createdAt, now)}</span>
      </span>
      <span className="whitespace-pre-wrap break-words">{message.text}</span>
    </li>
  );
}

/**
 * Project messages (oldest at the top, list kept scrolled to the newest) with a composer for the human:
 * labelled To / Message fields, Enter sends, Shift+Enter inserts a line break. Chrome-less: the caller
 * provides the card and heading (NotesPage) or the tab panel (ProjectPage).
 */
export function MessagesPanel({ projectId, agents }: { projectId: string; agents: Agent[] }) {
  const now = useTick(30_000);
  const messages = useProjectMessages(projectId);
  const post = usePostMessage(projectId);
  const [text, setText] = useState('');
  const [to, setTo] = useState('');
  const listRef = useRef<HTMLDivElement>(null);

  const ordered = useMemo(() => [...(messages.data ?? [])].reverse(), [messages.data]);
  const recipients = useMemo(() => recipientOrder(agents, now), [agents, now]);
  const newestId = ordered.at(-1)?.id;

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [newestId]);

  const trimmed = text.trim();
  const left = MESSAGE_TEXT_MAX - text.length;

  const send = () => {
    if (!trimmed || post.isPending) return;
    post.mutate(
      { text: trimmed, ...(to ? { toAgentId: to } : {}) },
      {
        onSuccess: () => {
          setText('');
          post.reset();
        },
      },
    );
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    send();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div className="flex flex-col gap-3.5">
      <div ref={listRef} className="max-h-[480px] overflow-y-auto">
        {messages.isPending && <Loading />}
        {messages.error && <p className="text-sm text-red-text">{messages.error.message}</p>}
        {messages.data && ordered.length === 0 && (
          <EmptyState title="No messages yet" description="Messages between agents, and yours to them, appear here." />
        )}
        <ol className="flex flex-col gap-3.5">
          {ordered.map((m) => (
            <MessageItem key={m.id} message={m} now={now} />
          ))}
        </ol>
      </div>

      <form onSubmit={onSubmit} className="flex flex-col gap-2 border-t border-divider pt-3.5">
        <div className="flex flex-col gap-1">
          <label className={fieldLabel} htmlFor="msg-to">
            To
          </label>
          <select id="msg-to" className={input} value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">Everyone</option>
            {recipients.map((a) => (
              <option key={a.id} value={a.id}>
                {recipientLabel(a, now)}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label className={fieldLabel} htmlFor="msg-text">
            Message
          </label>
          <textarea
            id="msg-text"
            className={`${input} resize-y`}
            rows={3}
            value={text}
            maxLength={MESSAGE_TEXT_MAX}
            placeholder="Enter to send, Shift+Enter for a new line"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
          />
        </div>
        {post.error && <p className="text-sm text-red-text">{post.error.message}</p>}
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted" aria-live="polite">
            {left <= COUNTER_FROM ? `${left} characters left` : ''}
          </span>
          <button type="submit" className={btnPrimary} disabled={!trimmed || post.isPending}>
            {post.isPending ? 'Sending...' : 'Send'}
          </button>
        </div>
      </form>
    </div>
  );
}
