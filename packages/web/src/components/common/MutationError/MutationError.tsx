import { errorLines, errorMessage } from '@/lib/common/errors';
import { cn } from '@/lib/utils';

export type MutationErrorSize = 'sm' | 'xs' | '13';

const SIZES: Record<MutationErrorSize, string> = { sm: 'text-sm', xs: 'text-xs', '13': 'text-[13px]' };

export interface MutationErrorProps {
  /** A query / mutation error (anything); nothing is rendered without one. */
  error: unknown;
  size?: MutationErrorSize;
  /** Text before the message (`"Could not move the task: "`). */
  prefix?: string;
  /** Text for a 409 instead of the server message. */
  conflict?: string;
  /** Text for a 503 instead of the server message. */
  unavailable?: string;
  /** Server 400 details as a list of `path: message` lines (`errorLines`). */
  detailed?: boolean;
  className?: string;
}

/**
 * The red error line under a form or list (`role="alert"`, `text-sm text-red-text`), replacing the hand-written
 * `{x.error && <p className="text-sm text-red-text">{x.error.message}</p>}` blocks.
 */
export function MutationError({
  error,
  size = 'sm',
  prefix = '',
  conflict,
  unavailable,
  detailed = false,
  className,
}: MutationErrorProps) {
  if (error === null || error === undefined || error === false) return null;
  const cls = cn(SIZES[size], 'text-red-text', className);
  if (detailed) {
    const lines = errorLines(error);
    if (lines.length > 1) {
      return (
        <ul role="alert" className={cn(cls, 'list-disc space-y-0.5 pl-5')}>
          {lines.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      );
    }
  }
  const text = errorMessage(error, { conflict, unavailable });
  return (
    <p role="alert" className={cls}>
      {prefix}
      {text}
    </p>
  );
}
