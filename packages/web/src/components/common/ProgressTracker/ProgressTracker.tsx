import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useInView } from '@/hooks/useInView';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { MOTION_EASING } from '@/lib/motion';
import { type SetupStep, setupDoneCount, setupPercent, setupValueText } from '@/lib/setup/setup';
import { cn } from '@/lib/utils';

/** The bar fills over 1100 ms (affectUI progress tracker). */
export const FILL_MS = 1100;

/**
 * `role="progressbar"` with `aria-valuetext` "3 of 8 done". The fill transitions over 1100 ms the first time the bar
 * is in view, then a light sweep runs across it; under reduced motion the width is set at once, no sweep.
 */
export function SetupProgressBar({
  done,
  total,
  label,
  className,
}: {
  done: number;
  total: number;
  label: string;
  className?: string;
}) {
  const reduced = useReducedMotion();
  const { ref, seen } = useInView<HTMLDivElement>(reduced);
  const [sweep, setSweep] = useState(false);
  useEffect(() => {
    if (!seen || reduced) return;
    setSweep(true);
    const t = setTimeout(() => setSweep(false), FILL_MS * 2);
    return () => clearTimeout(t);
  }, [seen, reduced, done]);
  const pct = setupPercent(done, total);
  return (
    <div
      ref={ref}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={done}
      aria-valuetext={setupValueText(done, total)}
      className={cn('relative h-1.5 overflow-hidden rounded-full bg-line', className)}
    >
      <div
        className="h-full rounded-full bg-accent"
        style={{
          width: `${seen || reduced ? pct : 0}%`,
          transition: reduced ? 'none' : `width ${FILL_MS}ms ${MOTION_EASING}`,
        }}
      />
      {!reduced && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-0 w-1/3 bg-gradient-to-r from-transparent via-white/50 to-transparent"
          style={{
            transform: sweep ? 'translateX(300%)' : 'translateX(-100%)',
            transition: sweep ? `transform ${FILL_MS}ms ${MOTION_EASING} ${FILL_MS / 2}ms` : 'none',
          }}
        />
      )}
    </div>
  );
}

/** Rolling count: a column of 0..total moved up so the current number shows (no roll under reduced motion). */
function RollingCount({ value, total }: { value: number; total: number }) {
  const reduced = useReducedMotion();
  const digits = Array.from({ length: total + 1 }, (_, i) => i);
  return (
    <span className="inline-block h-[1.25em] overflow-hidden align-bottom tabular-nums" aria-hidden="true">
      <span
        className="flex flex-col"
        style={{
          transform: `translateY(-${value * 1.25}em)`,
          transition: reduced ? 'none' : `transform 500ms ${MOTION_EASING}`,
        }}
      >
        {digits.map((n) => (
          <span key={n} className="h-[1.25em] leading-[1.25em]">
            {n}
          </span>
        ))}
      </span>
    </span>
  );
}

/** A tick that draws itself (stroke offset transition) when `done` turns true. */
function Tick({ done }: { done: boolean }) {
  const reduced = useReducedMotion();
  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-flex size-4 shrink-0 items-center justify-center rounded-[5px] border',
        done ? 'border-accent bg-accent text-white' : 'border-line-input bg-surface',
      )}
    >
      <svg viewBox="0 0 24 24" className="size-3" fill="none" stroke="currentColor" strokeWidth={3.5}>
        <path
          d="M5 12.5l4.5 4.5L19 7.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeDasharray={24}
          strokeDashoffset={done ? 0 : 24}
          style={{ transition: reduced ? 'none' : `stroke-dashoffset 450ms ${MOTION_EASING} 150ms` }}
        />
      </svg>
    </span>
  );
}

/**
 * Checklist with a progress bar. Rows are `role="checkbox"` + `aria-checked` and read-only here (the state comes from
 * data): activating a row navigates to the step's `href`. `compact` drops the title row padding for Settings.
 */
export function ProgressTracker({
  title,
  steps,
  compact = false,
  className,
}: {
  title: string;
  steps: readonly SetupStep[];
  compact?: boolean;
  className?: string;
}) {
  const done = setupDoneCount(steps);
  const total = steps.length;
  return (
    <div className={cn('flex flex-col', compact ? 'gap-2' : 'gap-3', className)}>
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-semibold text-fg">{title}</h3>
        <span className="flex items-baseline gap-1 whitespace-nowrap font-mono text-xs text-muted">
          <RollingCount value={done} total={total} />
          <span aria-hidden="true">/ {total}</span>
          <span className="sr-only">{setupValueText(done, total)}</span>
        </span>
      </div>
      <SetupProgressBar done={done} total={total} label={title} />
      <ul className="flex flex-col">
        {steps.map((s) => (
          <li key={s.id}>
            <Link
              to={s.href}
              role="checkbox"
              aria-checked={s.done}
              className="flex items-center gap-2.5 rounded-seg px-1 py-1.5 text-sm no-underline hover:bg-bg focus-visible:outline-2 focus-visible:outline-accent"
            >
              <Tick done={s.done} />
              <span className={cn('min-w-0 flex-1', s.done ? 'text-muted line-through' : 'text-fg')}>{s.label}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
