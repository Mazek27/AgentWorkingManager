import type { Message } from '@awm/shared';
import { MessageActions } from '@/components/common/MessageActions';
import { RelativeTime } from '@/components/common/RelativeTime';
import { projectHref } from '@/lib/nav/hrefs';
import { isOwnMessage, messageRecipient, messageSender } from '@/lib/notes/notes';

/**
 * One message: `<strong>main</strong> to everyone · 1h ago` over the text. The human's own messages
 * (`fromAgentId` null) are labelled "You" and carry a 3px accent left border (no bubble).
 */
export function MessageItem({ message, now }: { message: Message; now: number }) {
  const own = isOwnMessage(message);
  return (
    <li
      id={`message-${message.id}`}
      className={`group/msg flex flex-col gap-0.5 ${own ? 'border-l-[3px] border-accent pl-2.5' : ''}`}
      data-own={own || undefined}
    >
      <span className="flex justify-between gap-2 text-[13px]">
        <span className="min-w-0 truncate">
          <strong className="font-semibold">{messageSender(message)}</strong>{' '}
          <span className="text-muted">{messageRecipient(message)}</span>
        </span>
        <RelativeTime iso={message.createdAt} now={now} className="shrink-0 text-muted" />
      </span>
      <span className="whitespace-pre-wrap break-words text-[13px] leading-[18px]">{message.text}</span>
      <MessageActions
        label="Message actions"
        markdown={`**${messageSender(message)}** ${messageRecipient(message)}

${message.text}
`}
        href={`${projectHref(message.projectId)}/notes#message-${message.id}`}
      />
    </li>
  );
}
