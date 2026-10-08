import type { ReactNode } from 'react';
import { Link } from 'react-router';

export type StatTileTone = 'neutral' | 'purple' | 'amber' | 'accent' | 'green';

const TONES: Record<StatTileTone, { box: string; value: string }> = {
  neutral: { box: 'border-line bg-surface', value: 'text-fg' },
  /** "N need your input": purple panel. */
  purple: { box: 'border-purple-border bg-purple-panel', value: 'text-purple-deep' },
  amber: { box: 'border-line bg-surface', value: 'text-amber-deep' },
  accent: { box: 'border-line bg-surface', value: 'text-accent-text' },
  green: { box: 'border-line bg-surface', value: 'text-green-deep' },
};

/**
 * Stat tile (`padding 14px 16px; radius 12px`): 28px / 700 value over a 14px / 600 label. With `to` the whole tile is a
 * link (Overview tiles go to the Inbox / Agents / an anchor).
 */
export function StatTile({
  value,
  label,
  tone = 'neutral',
  to,
  className = '',
}: {
  value: ReactNode;
  label: ReactNode;
  tone?: StatTileTone;
  to?: string;
  className?: string;
}) {
  const t = TONES[tone];
  const cls = `block rounded-card border px-4 py-3.5 ${t.box} ${to ? 'transition-shadow hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent' : ''} ${className}`;
  const body = (
    <>
      <div className={`text-[28px] font-bold leading-[1.1] tabular-nums ${t.value}`}>{value}</div>
      <div className="mt-1 text-sm font-semibold text-muted">{label}</div>
    </>
  );
  return to ? (
    <Link to={to} className={cls}>
      {body}
    </Link>
  ) : (
    <div className={cls}>{body}</div>
  );
}
