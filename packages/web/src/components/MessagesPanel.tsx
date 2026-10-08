import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { MESSAGE_TEXT_MAX, type Agent, type Message } from '@awm/shared';
import { usePostMessage, useProjectMessages } from '../api/queries';
import { useTick } from '../hooks/useTick';
import { agentState, timeAgo } from '../lib/format';
import { btnPrimary, input, label } from '../lib/ui';
import { EmptyState, Loading } from './EmptyState';

/** Characters left at which the counter appears. */
const COUNTER_FROM = 200;

/** Live agents first, then the rest (each group in server order: newest seen first). */
function recipientOrder(agents: Agent[], now: number): Agent[] {
  const live = agents.filter((a) => agentState(a, now) === 'live');
  return [...live, ...agents.filter((a) => !live.includes(a))];
}

function MessageItem({ message, now }: { message: Message; now: number }) {
  return (
    <li className="text-sm">
      <div className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 truncate">
          <span className="font-medium">{message.fromName ?? 'you (UI)'}</span>
          {message.toAgentId && (
            <span className="ml-1.5 whitespace-nowrap rounded bg-sky-100 px-1.5 py-0.5 text-xs text-sky-800 dark:bg-sky-900/40 dark:text-sky-300">
              to {message.toName ?? 'agent'}
            </span>
          )}
        </span>
        <span className="shrink-0 text-xs text-slate-500 dark:text-zinc-400">{timeAgo(message.createdAt, now)}</span>
      </div>
      <p className="whitespace-pre-wrap break-words text-slate-600 dark:text-zinc-300">{message.text}</p>
    </li>
  );
}

/** Project messages (oldest at the top, list kept scrolled to the newest) with a composer for the human. */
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
    <div className="space-y-3">
      <div ref={listRef} className="max-h-96 overflow-y-auto">
        {messages.isPending && <Loading />}
        {messages.error && <p className="text-sm text-red-600 dark:text-red-400">{messages.error.message}</p>}
        {messages.data && ordered.length === 0 && (
          <EmptyState title="No messages yet" description="Agents coordinate here; you can write to them too." />
        )}
        <ol className="space-y-3">
          {ordered.map((m) => (
            <MessageItem key={m.id} message={m} now={now} />
          ))}
        </ol>
      </div>

      <form onSubmit={onSubmit} className="space-y-2 border-t border-slate-200 pt-3 dark:border-zinc-800">
        <div>
          <label className={label} htmlFor="msg-to">
            To
          </label>
          <select id="msg-to" className={input} value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">Everyone</option>
            {recipients.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {agentState(a, now) === 'live' ? '' : ' (not live)'}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className={label} htmlFor="msg-text">
            Message
          </label>
          <textarea
            id="msg-text"
            className={input}
            rows={3}
            value={text}
            maxLength={MESSAGE_TEXT_MAX}
            placeholder="Enter to send, Shift+Enter for a new line"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
          />
        </div>
        {post.error && <p className="text-sm text-red-600 dark:text-red-400">{post.error.message}</p>}
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-slate-500 dark:text-zinc-400" aria-live="polite">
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
