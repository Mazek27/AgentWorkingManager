import type { ReactNode } from 'react';
import { chip, chipTone, type ChipTone } from '../../lib/ui';

/**
 * Chip / badge (`padding 1px 8px; 12px; radius 999px`). `semantic` chips (status, counts, "needs input") are
 * weight 600; descriptive chips ("agent idle", "DoD checked", "waiting on 1: ...") stay weight 400. `mono` is the
 * id chip (`#142`, JetBrains Mono 11px).
 */
export function Chip({
  tone = 'neutral',
  semantic = false,
  mono = false,
  title,
  className = '',
  children,
}: {
  tone?: ChipTone;
  semantic?: boolean;
  mono?: boolean;
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={`${chip} ${chipTone(tone)} ${semantic ? 'font-semibold' : ''} ${mono ? 'font-mono text-[11px]' : ''} ${className}`}
      title={title}
    >
      {children}
    </span>
  );
}
