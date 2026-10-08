import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { MESSAGE_TEXT_MAX, type Agent } from '@awm/shared';
import { usePostMessage, useProjectMessages } from '@/api/queries';
import { useTick } from '@/hooks/useTick';
import { recipientLabel, recipientOrder } from '@/lib/notes';
import { editorKeyDown } from '@/lib/editorKeys';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { MessageItem } from '@/components/notes/MessageItem';
import { Button } from '@/components/ui/Button';
import { Label } from '@/components/ui/Label';
import { Select } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Textarea';

/** Characters left at which the counter appears. */
const COUNTER_FROM = 200;

/**
 * Project messages (oldest at the top, list kept scrolled to the newest) with a composer for the human:
 * labelled To / Message fields, Enter sends, Shift+Enter inserts a line break. Chrome-less: the caller
 * provides the card and heading (the Notes tab).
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

  const onKeyDown = editorKeyDown({ onSave: send, save: 'enter' });

  return (
    <div className="flex flex-col gap-3.5">
      <div ref={listRef} className="max-h-[480px] overflow-y-auto">
        {messages.isPending && <Loading />}
        <MutationError error={messages.error} />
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
          <Label variant="strong" htmlFor="msg-to">
            To
          </Label>
          <Select
            id="msg-to"
            value={to}
            onValueChange={setTo}
            options={[{ value: '', label: 'Everyone' }, ...recipients.map((a) => ({ value: a.id, label: recipientLabel(a, now) }))]}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label variant="strong" htmlFor="msg-text">
            Message
          </Label>
          <Textarea
            id="msg-text"
            className="resize-y"
            rows={3}
            value={text}
            maxLength={MESSAGE_TEXT_MAX}
            placeholder="Enter to send, Shift+Enter for a new line"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
          />
        </div>
        <MutationError error={post.error} />
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted" aria-live="polite">
            {left <= COUNTER_FROM ? `${left} characters left` : ''}
          </span>
          <Button type="submit" variant="primary" disabled={!trimmed || post.isPending}>
            {post.isPending ? 'Sending...' : 'Send'}
          </Button>
        </div>
      </form>
    </div>
  );
}
