// Pure formatting helpers for the AWM monitor pane. No runtime imports.
import type { MonitorAgentStatus } from '../../../types';

const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));

/** 42000 -> "0:42", 192000 -> "3:12", 3725000 -> "1:02:05". Negative / NaN -> "0:00". */
export function fmtDuration(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
}

/** 1234 -> "1.2s". Negative / NaN -> "0.0s". */
export function fmtSeconds(ms: number): string {
  const v = Number.isFinite(ms) && ms > 0 ? ms : 0;
  return `${(Math.floor(v / 100) / 10).toFixed(1)}s`;
}

function trim1(x: number): string {
  return (Math.floor(x * 10) / 10).toFixed(1).replace(/\.0$/, '');
}

/** 950 -> "950", 9000 -> "9k", 212000 -> "212k", 1200000 -> "1.2M". */
export function fmtTokens(n: number): string {
  const v = Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  if (v < 1000) return String(v);
  if (v < 1_000_000) {
    const k = v / 1000;
    return k < 10 ? `${trim1(k)}k` : `${Math.round(k)}k`;
  }
  if (v < 1_000_000_000) return `${trim1(v / 1_000_000)}M`;
  return `${trim1(v / 1_000_000_000)}B`;
}

/** 1.836 -> "$1.84". Negative / NaN -> "$0.00". */
export function fmtCost(usd: number): string {
  const v = Number.isFinite(usd) && usd > 0 ? usd : 0;
  return `$${v.toFixed(2)}`;
}

/** bar(3, 10, 10) -> "███░░░░░░░". Clamps; total <= 0 gives an empty bar. */
export function bar(done: number, total: number, width: number): string {
  const w = Math.max(0, Math.floor(width) || 0);
  if (w === 0) return '';
  const ratio = total > 0 && Number.isFinite(done) ? Math.min(1, Math.max(0, done / total)) : 0;
  const filled = Math.round(ratio * w);
  return '█'.repeat(filled) + '░'.repeat(w - filled);
}

/** Cut to `width` columns, ending in "…" when cut. Counts code points as width 1. */
export function clip(text: string, width: number): string {
  const w = Math.max(0, Math.floor(width) || 0);
  const chars = Array.from(text);
  if (chars.length <= w) return text;
  if (w === 0) return '';
  return `${chars.slice(0, w - 1).join('')}…`;
}

/** Clip, then pad with spaces to exactly `width` columns. */
export function padRight(text: string, width: number): string {
  const c = clip(text, width);
  const w = Math.max(0, Math.floor(width) || 0);
  return c + ' '.repeat(Math.max(0, w - Array.from(c).length));
}

/** "stale in 11 min" while in the future, "stale" once past, '' when unknown/invalid. */
export function staleIn(staleAt: string | number | undefined, now: number): string {
  if (staleAt === undefined || staleAt === '') return '';
  const t = typeof staleAt === 'number' ? staleAt : Date.parse(staleAt);
  if (!Number.isFinite(t)) return '';
  const left = t - now;
  if (left <= 0) return 'stale';
  return `stale in ${Math.max(1, Math.ceil(left / 60000))} min`;
}

export type StatusTone = 'accent' | 'dim' | 'error';

export function statusGlyph(status: MonitorAgentStatus): { glyph: string; tone: StatusTone } {
  switch (status) {
    case 'running':
      return { glyph: '▶', tone: 'accent' };
    case 'idle':
    case 'waiting':
      return { glyph: '◦', tone: 'dim' };
    case 'completed':
      return { glyph: '✓', tone: 'dim' };
    case 'failed':
    case 'killed':
      return { glyph: '✗', tone: 'error' };
    default:
      return { glyph: '…', tone: 'dim' };
  }
}
