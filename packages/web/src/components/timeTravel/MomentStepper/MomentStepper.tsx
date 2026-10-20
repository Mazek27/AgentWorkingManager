import { clampMoment, TIME_TRAVEL_STEP_MS } from '@/lib/tasks/timeTravel';
import { cn } from '@/lib/utils';

const pad = (n: number) => String(n).padStart(2, '0');

/** Local `YYYY-MM-DD HH:mm`. */
export function momentLabel(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const stepClass =
  'inline-flex size-4 items-center justify-center rounded-md text-muted hover:bg-bg hover:text-fg focus-visible:outline-2 focus-visible:outline-accent disabled:pointer-events-none disabled:opacity-40';

function Chevron({ dir }: { dir: 'left' | 'right' }) {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={dir === 'left' ? 'M15 6l-6 6 6 6' : 'M9 6l6 6-6 6'} />
    </svg>
  );
}

/**
 * Bordered control of the Time travel card: earlier / later buttons (one TIME_TRAVEL_STEP_MS each, clamped to the
 * window) around the picked moment (`YYYY-MM-DD HH:mm`, or `Now` at the right end).
 */
export function MomentStepper({
  fromMs,
  toMs,
  value,
  onChange,
  label = 'Moment',
  className,
}: {
  fromMs: number;
  toMs: number;
  value: number;
  onChange: (ms: number) => void;
  label?: string;
  className?: string;
}) {
  const step = (dir: -1 | 1) => onChange(clampMoment(value + dir * TIME_TRAVEL_STEP_MS, fromMs, toMs));
  return (
    <div
      role="group"
      aria-label={label}
      className={cn(
        'inline-flex items-center gap-3 rounded-ctl border border-line-input bg-surface px-2.5 py-1.5',
        className,
      )}
    >
      <button
        type="button"
        aria-label="Earlier"
        className={stepClass}
        disabled={value <= fromMs}
        onClick={() => step(-1)}
      >
        <Chevron dir="left" />
      </button>
      <span className="min-w-[7rem] text-center font-mono text-xs text-fg">
        {value >= toMs ? 'Now' : momentLabel(value)}
      </span>
      <button type="button" aria-label="Later" className={stepClass} disabled={value >= toMs} onClick={() => step(1)}>
        <Chevron dir="right" />
      </button>
    </div>
  );
}
