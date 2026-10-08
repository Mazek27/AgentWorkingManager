import type { ReactNode } from 'react';
import { pillOutline, type PillTone } from '../../lib/ui';

/**
 * Outline filter pill (`padding 6px 12px; radius 999px; 13px`): "Needs input 2" (purple), "Show archived",
 * "Trash 2". A toggle: `aria-pressed` mirrors `active`.
 */
export function OutlinePill({
  active = false,
  tone = 'neutral',
  onClick,
  title,
  className = '',
  children,
}: {
  active?: boolean;
  tone?: PillTone;
  onClick?: () => void;
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button type="button" aria-pressed={active} title={title} className={`${pillOutline(active, tone)} ${className}`} onClick={onClick}>
      {children}
    </button>
  );
}
