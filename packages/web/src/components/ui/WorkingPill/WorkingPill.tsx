import { useEffect, useRef, useState } from 'react';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { formatDuration } from '@/lib/motion';
import { cn } from '@/lib/utils';

const ROLL_MS = 400;
const RAYS = Array.from({ length: 8 }, (_, i) => i);

/** Eight rays around a centre, opacity staggered by `--i` (see motion.css). */
function Spinner() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="size-[1em] shrink-0 text-accent">
      {RAYS.map((i) => (
        <line
          key={i}
          x1="8"
          y1="1.5"
          x2="8"
          y2="4.5"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          transform={`rotate(${i * 45} 8 8)`}
          className="awm-ray"
          style={{ ['--i' as string]: i }}
        />
      ))}
    </svg>
  );
}

function Check() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="size-[1em] shrink-0 text-green-deep">
      <path
        d="M3.5 8.5l3 3 6-6.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="awm-check"
      />
    </svg>
  );
}

/** The text of the pill: the label, or `Done in 1m 05s` once finished (`Done` without a known duration). */
export function pillText(label: string, done: boolean, elapsedMs?: number): string {
  if (!done) return label;
  return elapsedMs !== undefined ? `Done in ${formatDuration(elapsedMs)}` : 'Done';
}

/**
 * Agent work pill: eight-ray spinner and a label that rolls to its new text (the old one rolls up and blurs out, the
 * new one rolls in) while the pill follows the measured label width; long labels truncate with an ellipsis. `done`
 * turns the spinner into a drawn check and the label into `Done in <elapsed>`. `role="status"` announces changes.
 * No animation under reduced motion (the label just changes).
 */
export function WorkingPill({
  label,
  done = false,
  elapsedMs,
  size = 'md',
  className,
}: {
  label: string;
  done?: boolean;
  elapsedMs?: number;
  size?: 'sm' | 'md';
  className?: string;
}) {
  const reduced = useReducedMotion();
  const text = pillText(label, done, elapsedMs);
  const [shown, setShown] = useState(text);
  const [leaving, setLeaving] = useState<string | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  const textRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (text === shown) return;
    setLeaving(reduced ? null : shown);
    setShown(text);
    if (reduced) return;
    const id = setTimeout(() => setLeaving(null), ROLL_MS);
    return () => clearTimeout(id);
  }, [text, shown, reduced]);

  useEffect(() => {
    const el = textRef.current;
    if (!el) return;
    // `scrollWidth` is a whole number rounded down: a label of 41.09px in a 41px box is cut to `step 2…`. Round up.
    const measure = () => {
      const range = document.createRange();
      range.selectNodeContents(el);
      setWidth(Math.ceil(range.getBoundingClientRect().width));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [shown]);

  const animate = !reduced;
  return (
    <span
      role="status"
      aria-live="polite"
      data-working-pill=""
      data-done={done ? '' : undefined}
      data-size={size}
      className={cn(
        'inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface font-medium text-fg-body',
        size === 'sm' ? 'h-5 px-1.5 text-[11px]' : 'h-6 px-2 text-xs',
        className,
      )}
    >
      {done ? <Check /> : <Spinner />}
      <span
        data-pill-label=""
        className={cn(
          'relative inline-block min-w-0 overflow-hidden whitespace-nowrap',
          animate && 'transition-[width] duration-300 ease-out',
        )}
        style={width !== null ? { width, maxWidth: '100%' } : { maxWidth: '100%' }}
      >
        <span key={shown} ref={textRef} className={cn('block truncate', animate && leaving !== null && 'awm-roll-in')}>
          {shown}
        </span>
        {leaving !== null && (
          <span aria-hidden="true" className="awm-roll-out absolute inset-0 block truncate">
            {leaving}
          </span>
        )}
      </span>
    </span>
  );
}
