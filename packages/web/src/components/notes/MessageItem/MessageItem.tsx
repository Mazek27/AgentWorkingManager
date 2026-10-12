import type { Message } from '@awm/shared';
import { isOwnMessage, messageRecipient, messageSender } from '@/lib/notes/notes';
import { RelativeTime } from '@/components/common/RelativeTime';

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
        <RelativeTime iso={message.createdAt} now={now} className="shrink-0 text-muted" />
      </span>
      <span className="whitespace-pre-wrap break-words">{message.text}</span>
    </li>
  );
}
