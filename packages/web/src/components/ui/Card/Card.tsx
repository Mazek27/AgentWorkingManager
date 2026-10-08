import type { ComponentPropsWithoutRef, ElementType } from 'react';
import { cva } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const cardCva = cva('border border-line bg-surface', {
  variants: {
    /** `card` = 12px (panels, lists); `board` = 10px (board cards, option buttons, banners). */
    radius: { card: 'rounded-card', board: 'rounded-board' },
  },
  defaultVariants: { radius: 'card' },
});

export type CardRadius = 'card' | 'board';

/** `cardVariants()` = `lib/ui.ts` `card`; `cardVariants({ radius: 'board' })` = `cardBoard`. */
export function cardVariants(opts: { radius?: CardRadius; className?: string } = {}): string {
  return cn(cardCva({ radius: opts.radius }), opts.className);
}

type CardTag = 'div' | 'section' | 'article' | 'aside' | 'li' | 'ul' | 'ol' | 'header' | 'footer' | 'form' | 'nav';

export type CardProps<T extends CardTag = 'div'> = { as?: T; radius?: CardRadius } & ComponentPropsWithoutRef<T>;

/** White bordered container. Rows inside use `divide-y divide-divider`. */
export function Card<T extends CardTag = 'div'>({ as, radius, className, ...rest }: CardProps<T>) {
  const Tag = (as ?? 'div') as ElementType;
  return <Tag className={cardVariants({ radius, className })} {...rest} />;
}
