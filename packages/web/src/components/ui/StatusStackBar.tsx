import type { CSSProperties } from 'react';
import type { Status } from '@awm/shared';
import { METRICS_STATUS_ORDER } from '../../lib/metrics';

export type StatusStackPalette = 'projects' | 'metrics';
export type StatusStackSize = 'sm' | 'md' | 'lg';

/**
 * Segment colours: the projects bar uses the column colours (todo `col-todo`, blocked `amber`); the metrics bars
 * lighten todo (`dot-idle`) and blocked (`amber-bar`).
 */
export const STACK_PALETTES: Record<StatusStackPalette, Record<Status, string>> = {
  projects: { todo: 'bg-col-todo', in_progress: 'bg-accent', blocked: 'bg-amber', done: 'bg-green' },
  metrics: { todo: 'bg-dot-idle', in_progress: 'bg-accent', blocked: 'bg-amber-bar', done: 'bg-green' },
};

/** `sm` 8px (project cards), `md` 10px (metrics per task), `lg` 14px (metrics total). */
const SIZES: Record<StatusStackSize, string> = { sm: 'h-2', md: 'h-2.5', lg: 'h-3.5' };

/**
 * Percent width of each status segment (one decimal), always summing to exactly 100 when the total is positive:
 * the last non-zero segment takes the rounding remainder. Zero values stay 0 (segment not rendered).
 */
export function stackWidths(values: Record<Status, number>): Record<Status, number> {
  const out = { todo: 0, in_progress: 0, blocked: 0, done: 0 } as Record<Status, number>;
  const total = METRICS_STATUS_ORDER.reduce((sum, s) => sum + Math.max(0, values[s]), 0);
  if (total <= 0) return out;
  let used = 0;
  let last: Status | null = null;
  for (const s of METRICS_STATUS_ORDER) {
    const v = Math.max(0, values[s]);
    if (v <= 0) continue;
    out[s] = Math.round((v / total) * 1000) / 10;
    used += out[s];
    last = s;
  }
  if (last) out[last] = Math.round((out[last] + (100 - used)) * 10) / 10;
  return out;
}

/**
 * Stacked status bar (`gap 2px; radius 4px; overflow hidden`) from task counts (projects) or milliseconds
 * (metrics). Order: todo, in progress, blocked, done. `style.width` lets per-task metrics rows scale the bar to
 * the longest task.
 */
export function StatusStackBar({
  values,
  palette,
  size = 'sm',
  title,
  className = '',
  style,
}: {
  values: Record<Status, number>;
  palette: StatusStackPalette;
  size?: StatusStackSize;
  title?: string;
  className?: string;
  style?: CSSProperties;
}) {
  const widths = stackWidths(values);
  const colours = STACK_PALETTES[palette];
  const empty = METRICS_STATUS_ORDER.every((s) => widths[s] === 0);
  return (
    <div
      className={`flex ${SIZES[size]} w-full gap-[2px] overflow-hidden rounded-[4px] ${empty ? 'bg-line' : ''} ${className}`}
      title={title}
      aria-label={title}
      role={title ? 'img' : undefined}
      style={style}
    >
      {METRICS_STATUS_ORDER.map((s) =>
        widths[s] > 0 ? <div key={s} data-status={s} className={colours[s]} style={{ width: `${widths[s]}%` }} /> : null,
      )}
    </div>
  );
}
