import type { ReactNode } from 'react';
import { Tip } from '@/components/ui/Tooltip';
import { cn } from '@/lib/utils';

export interface RemoveButtonProps {
  /** Accessible name (`Unlink <path>`, `Remove dependency <title>`). */
  label: string;
  /** Short tooltip (`Unlink`, `Remove dependency`). */
  tip: string;
  disabled?: boolean;
  onClick: () => void;
  className?: string;
  /** The glyph (default `x`). */
  children?: ReactNode;
}

/** The small muted `x` that turns red on hover: unlinks a file / commit or removes a dependency. */
export function RemoveButton({ label, tip, disabled, onClick, className, children = 'x' }: RemoveButtonProps) {
  return (
    <Tip content={tip}>
      <button
        type="button"
        className={cn('rounded px-1 text-muted hover:bg-red-bg hover:text-red-text disabled:opacity-50', className)}
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
      >
        {children}
      </button>
    </Tip>
  );
}
