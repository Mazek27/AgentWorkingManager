import { type Agent, MESSAGE_TEXT_MAX } from '@awm/shared';
import type { FormEvent, KeyboardEvent } from 'react';
import { useMemo } from 'react';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { recipientLabel, recipientOrder } from '@/lib/notes/notes';

/** Characters left at which the counter appears. */
const COUNTER_FROM = 200;

export interface MessageComposerProps {
  agents: Agent[];
  now: number;
  text: string;
  onTextChange: (text: string) => void;
  /** Recipient agent id; '' = everyone. */
  to: string;
  onToChange: (to: string) => void;
  onSend: () => void;
  pending?: boolean;
  error?: unknown;
}

/**
 * Compact composer of the Messages card: a small recipient select, then one row with a single-line input
 * ("Write to the agents...", Enter sends) and the primary Send button, plus the characters-left counter.
 */
export function MessageComposer({
  agents,
  now,
  text,
  onTextChange,
  to,
  onToChange,
  onSend,
  pending = false,
  error,
}: MessageComposerProps) {
  const recipients = useMemo(() => recipientOrder(agents, now), [agents, now]);
  const left = MESSAGE_TEXT_MAX - text.length;
  const disabled = !text.trim() || pending;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    onSend();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      onSend();
    }
  };

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-2 border-t border-divider pt-3">
      <Select
        aria-label="Send to"
        size="xs"
        value={to}
        onValueChange={onToChange}
        options={[
          { value: '', label: 'Everyone' },
          ...recipients.map((a) => ({ value: a.id, label: recipientLabel(a, now) })),
        ]}
      />
      <div className="flex items-center gap-2">
        <Input
          aria-label="Message"
          size="sm"
          value={text}
          maxLength={MESSAGE_TEXT_MAX}
          placeholder="Write to the agents…"
          onChange={(e) => onTextChange(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <Button type="submit" size="sm" variant="primary" disabled={disabled}>
          {pending ? 'Sending...' : 'Send'}
        </Button>
      </div>
      <MutationError error={error} />
      <span className="text-xs text-muted" aria-live="polite">
        {left <= COUNTER_FROM ? `${left} characters left` : ''}
      </span>
    </form>
  );
}
