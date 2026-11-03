/** Pure helpers behind `ui/NumberTicker`: split a formatted number into parts keyed from the right. */

export type TickerPart = { kind: 'digit'; key: string; digit: number } | { kind: 'static'; key: string; text: string };

export type TickerDirection = 'up' | 'down';

/** Digit columns hold 0..9 plus a trailing 0 so that 9 -> 0 can roll on. */
export const TICKER_STACK = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0] as const;

/**
 * Formats `value` and splits it into digit and static parts (group / decimal separators, currency, percent, ...).
 * Keys count from the right per kind (`d0` is the ones column), so the ones column keeps its identity when the
 * number grows or shrinks.
 */
export function splitTicker(value: number, format?: Intl.NumberFormatOptions, locale?: string): TickerPart[] {
  const parts = new Intl.NumberFormat(locale, format).formatToParts(value);
  const out: TickerPart[] = [];
  let digits = 0;
  let statics = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]!;
    if (p.type === 'integer' || p.type === 'fraction') {
      const chars = [...p.value];
      for (let c = chars.length - 1; c >= 0; c--) {
        const n = Number(chars[c]);
        if (Number.isNaN(n)) out.unshift({ kind: 'static', key: `s${statics++}`, text: chars[c]! });
        else out.unshift({ kind: 'digit', key: `d${digits++}`, digit: n });
      }
    } else {
      out.unshift({ kind: 'static', key: `s${statics++}`, text: p.value });
    }
  }
  return out;
}

/** The plain string of a formatted number (the sr-only text). */
export function tickerText(value: number, format?: Intl.NumberFormatOptions, locale?: string): string {
  return new Intl.NumberFormat(locale, format).format(value);
}

export function tickerDirection(prev: number, next: number): TickerDirection {
  return next >= prev ? 'up' : 'down';
}

/**
 * Row of the 11-row stack a column rests on. Rolling up onto 0 from a higher digit uses the trailing 0 (row 10)
 * so the column keeps rolling forward instead of spinning back.
 */
export function columnRow(digit: number, prevDigit: number | undefined, direction: TickerDirection): number {
  if (digit === 0 && direction === 'up' && prevDigit !== undefined && prevDigit > 0) return 10;
  return digit;
}
