import type { ComponentPropsWithoutRef, ElementType } from 'react';
import { cva } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const cardCva = cva('border border-line bg-surface', {
  variants: {
    /** `card` = 12px (panels, lists); `board` = 10px (board cards, option buttons, banners). */
    radius: { card: 'rounded-card', board: 'rounded-board' },
    /** Keyboard-selected card (j / k): `box-shadow 0 0 0 2px accent`. */
    selected: { true: 'ring-2 ring-accent', false: '' },
  },
  defaultVariants: { radius: 'card', selected: false },
});

export type CardRadius = 'card' | 'board';

/** `cardVariants()` = the 12px panel; `{ radius: 'board' }` = the 10px board card; `selected` adds the j / k ring. */
export function cardVariants(opts: { radius?: CardRadius; selected?: boolean; className?: string } = {}): string {
  return cn(cardCva({ radius: opts.radius, selected: opts.selected }), opts.className);
}

/** Left inset of a keyboard-selected row inside a list card (`inset 3px 0 0` accent): List rows, Inbox rows. */
export const selectedRowClass = 'shadow-[inset_3px_0_0_var(--awm-accent)]';

type CardTag = 'div' | 'section' | 'article' | 'aside' | 'li' | 'ul' | 'ol' | 'header' | 'footer' | 'form' | 'nav';

export type CardProps<T extends CardTag = 'div'> = { as?: T; radius?: CardRadius } & ComponentPropsWithoutRef<T>;

/** White bordered container. Rows inside use `divide-y divide-divider`. */
export function Card<T extends CardTag = 'div'>({ as, radius, className, ...rest }: CardProps<T>) {
  const Tag = (as ?? 'div') as ElementType;
  return <Tag className={cardVariants({ radius, className })} {...rest} />;
}
