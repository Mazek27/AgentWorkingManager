import type { ReactNode } from 'react';
import { eyebrow } from '../../lib/ui';

/** Eyebrow / table header text: 12px, 600, uppercase, 0.05em, muted. */
export function Eyebrow({
  as: Tag = 'p',
  className = '',
  children,
}: {
  as?: 'p' | 'span' | 'h2' | 'h3' | 'th' | 'div';
  className?: string;
  children: ReactNode;
}) {
  return <Tag className={`${eyebrow} ${className}`}>{children}</Tag>;
}
