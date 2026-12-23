import { useEffect, useMemo, useRef, useState } from 'react';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { MOTION_EASING, TICKER_MS } from '@/lib/motion';
import { columnRow, splitTicker, TICKER_STACK, tickerDirection, tickerText } from '@/lib/motion/ticker';
import { cn } from '@/lib/utils';

export interface NumberTickerProps {
  value: number;
  /** `Intl.NumberFormat` options (decimals, currency, percent, ...). */
  format?: Intl.NumberFormatOptions;
  /** Default `en-US` (the UI is English; keeps server and client output equal). */
  locale?: string;
  /** Roll duration in ms (default `TICKER_MS`). */
  duration?: number;
  /** Delay before the roll in ms. */
  delay?: number;
  className?: string;
}

/**
 * Odometer: every digit is a column of 0-9 (+ a trailing 0) that rolls up or down with the change. The first time it
 * scrolls into view it counts in from zero (IntersectionObserver; skipped in static render). Screen readers get the full
 * value once (sr-only, `aria-live="polite"`), the digits are `aria-hidden`; under reduced motion the value changes at once.
 */
export function NumberTicker({
  value,
  format,
  locale = 'en-US',
  duration = TICKER_MS,
  delay = 0,
  className,
}: NumberTickerProps) {
  const reduced = useReducedMotion();
  const ref = useRef<HTMLSpanElement>(null);
  const canObserve = typeof window !== 'undefined' && typeof IntersectionObserver !== 'undefined';
  const [seen, setSeen] = useState(!canObserve || reduced);
  const prev = useRef(value);

  useEffect(() => {
    if (seen || !canObserve || !ref.current) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        setSeen(true);
        io.disconnect();
      }
    });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [seen, canObserve]);

  const shown = seen || reduced ? value : 0;
  const before = prev.current;
  useEffect(() => {
    prev.current = shown;
  }, [shown]);

  const direction = tickerDirection(before, shown);
  const parts = useMemo(() => splitTicker(shown, format, locale), [shown, format, locale]);
  const prevDigits = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of splitTicker(before, format, locale)) if (p.kind === 'digit') m.set(p.key, p.digit);
    return m;
  }, [before, format, locale]);
  const text = tickerText(value, format, locale);
  const ms = reduced ? 0 : duration;

  return (
    <span ref={ref} className={cn('inline-flex tabular-nums', className)} data-number-ticker>
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {text}
      </span>
      <span aria-hidden="true" className="inline-flex items-baseline">
        {parts.map((p) =>
          p.kind === 'static' ? (
            <span key={p.key} className="whitespace-pre">
              {p.text}
            </span>
          ) : (
            <span
              key={p.key}
              data-digit={p.digit}
              className="relative inline-block h-[1em] overflow-hidden leading-none"
            >
              <span
                className="flex flex-col"
                style={{
                  transform: `translateY(-${columnRow(p.digit, prevDigits.get(p.key), direction)}em)`,
                  transition: ms ? `transform ${ms}ms ${MOTION_EASING} ${delay}ms` : 'none',
                }}
              >
                {TICKER_STACK.map((d, i) => (
                  <span key={i} className="block h-[1em] leading-none">
                    {d}
                  </span>
                ))}
              </span>
            </span>
          ),
        )}
      </span>
    </span>
  );
}
