import { cva } from 'class-variance-authority';
import type { ComponentProps, ReactNode } from 'react';
import { NumberTicker } from '@/components/ui/NumberTicker';
import { Tip } from '@/components/ui/Tooltip';
import { cn } from '@/lib/utils';

/**
 * A round count (sidebar, mobile top bar, project tabs): 18px tall, mono 11px 700, never a word, only a number.
 * `inbox` is the only solid tone (purple on white) and is reserved for the Inbox; `purple` / `red` / `amber` / `neutral` are tints.
 */
export const counterVariants = cva(
  'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1.5 font-mono text-[11px] leading-none font-bold tabular-nums',
  {
    variants: {
      tone: {
        inbox: 'bg-purple text-white',
        purple: 'bg-purple-chip text-purple-text',
        red: 'bg-red-bg text-red-text',
        amber: 'bg-amber-chip text-amber-text',
        neutral: 'bg-chip text-fg-body',
      },
    },
    defaultVariants: { tone: 'neutral' },
  },
);

export type CounterTone = 'inbox' | 'purple' | 'red' | 'amber' | 'neutral';

export interface CounterProps extends Omit<ComponentProps<'span'>, 'title' | 'children'> {
  tone?: CounterTone;
  /** The number shown. */
  count: number;
  /** Tooltip (replaces `title`). */
  tip?: ReactNode;
}

export function Counter({ tone = 'neutral', count, tip, className, ...rest }: CounterProps) {
  return (
    <Tip content={tip}>
      <span className={cn(counterVariants({ tone }), className)} {...rest}>
        <NumberTicker value={count} />
      </span>
    </Tip>
  );
}
