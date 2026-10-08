import type { ReactNode } from 'react';
import { Toggle, type ToggleTone } from '@/components/ui/Toggle';
import { Tip } from '@/components/ui/Tooltip';

/**
 * @deprecated Transitional shim (D-5): the old `OutlinePill` props on `Toggle variant="pill"`. Use `Toggle`
 * (`pressed` / `onPressedChange`, `Tip` for the tooltip); WCR-11 deletes this file.
 */
export function OutlinePill({
  active = false,
  tone = 'neutral',
  onClick,
  title,
  className,
  children,
}: {
  active?: boolean;
  tone?: ToggleTone;
  onClick?: () => void;
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Tip content={title}>
      <Toggle variant="pill" tone={tone} pressed={active} onPressedChange={() => onClick?.()} className={className}>
        {children}
      </Toggle>
    </Tip>
  );
}
