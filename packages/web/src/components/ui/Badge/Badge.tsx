import type { ComponentProps, ReactNode } from 'react';
import { cva } from 'class-variance-authority';
import { BADGE_TONE_CLASSES, type BadgeTone } from '@/lib/common/tones';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/Tooltip';

/**
 * Badge / chip box (`padding 1px 8px; 12px; radius 999px`) in a `BadgeTone`. `semantic` (status, counts, "needs
 * input") is weight 600, descriptive chips stay 400; `mono` is the id chip (`#142`, JetBrains Mono 11px; `leading-4`
 * keeps the 16px line of `text-xs`).
 */
export const badgeVariants = cva('inline-flex items-center whitespace-nowrap rounded-full px-2 py-px text-xs', {
  variants: {
    tone: BADGE_TONE_CLASSES,
    semantic: { true: 'font-semibold', false: '' },
    mono: { true: 'font-mono text-[11px] leading-4', false: '' },
  },
  defaultVariants: { tone: 'neutral', semantic: false, mono: false },
});

export interface BadgeProps extends Omit<ComponentProps<'span'>, 'title'> {
  tone?: BadgeTone;
  semantic?: boolean;
  mono?: boolean;
  /** Tooltip (replaces `title`). */
  tip?: ReactNode;
}

export function Badge({ tone = 'neutral', semantic = false, mono = false, tip, className, ...rest }: BadgeProps) {
  return (
    <Tip content={tip}>
      <span className={cn(badgeVariants({ tone, semantic, mono }), className)} {...rest} />
    </Tip>
  );
}
