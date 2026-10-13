import { useEffect, useMemo, useRef, useState } from 'react';
import type { Agent } from '@awm/shared';
import { usePostMessage, useProjectMessages } from '@/api/queries';
import { useTick } from '@/hooks/useTick';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { MessageItem } from '@/components/notes/MessageItem';
import { MessageComposer } from '@/components/notes/MessageComposer';

/**
 * Project messages (oldest at the top, list kept scrolled to the newest) with a composer for the human:
 * compact single-line composer (Enter sends). Chrome-less: the caller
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
  const newestId = ordered.at(-1)?.id;

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [newestId]);

  const trimmed = text.trim();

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

      <MessageComposer
        agents={agents}
        now={now}
        text={text}
        onTextChange={setText}
        to={to}
        onToChange={setTo}
        onSend={send}
        pending={post.isPending}
        error={post.error}
      />
    </div>
  );
}
