import type { Status } from '@awm/shared';
import type { CSSProperties } from 'react';
import { Tip } from '@/components/ui/Tooltip';
import { STATUS_ORDER, STATUS_STYLE } from '@/lib/tasks/status';
import { cn } from '@/lib/utils';

/**
 * Segment colours (`STATUS_STYLE[s].bar`): the projects bar uses the column colours (todo `col-todo`, blocked
 * `amber`); the metrics bars lighten todo (`dot-idle`) and blocked (`amber-bar`).
 */
export type StatusStackPalette = 'projects' | 'metrics';
export type StatusStackSize = 'xs' | 'sm' | 'md' | 'lg';

/** `xs` 6px (milestone / sprint bars), `sm` 8px (project cards), `md` 10px (metrics per task), `lg` 14px (metrics total). */
const SIZES: Record<StatusStackSize, string> = { xs: 'h-1.5', sm: 'h-2', md: 'h-2.5', lg: 'h-3.5' };

/**
 * Percent width of each status segment (one decimal), always summing to exactly 100 when the total is positive:
 * the last non-zero segment takes the rounding remainder. Zero values stay 0 (segment not rendered); a status missing
 * from `values` (e.g. `in_review` of a subtask) is missing from the result too.
 */
export function stackWidths<K extends Status>(values: Record<K, number>): Record<K, number> {
  const keys = STATUS_ORDER.filter((s): s is K & Status => s in values);
  const out = Object.fromEntries(keys.map((s) => [s, 0])) as Record<K, number>;
  const total = keys.reduce((sum, s) => sum + Math.max(0, values[s]), 0);
  if (total <= 0) return out;
  let used = 0;
  let last: K | null = null;
  for (const s of keys) {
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
 * (metrics). Order: todo, in progress, blocked, in review, done. `style.width` lets per-task metrics rows scale the bar to
 * the longest task.
 */
export function StatusStackBar({
  values,
  palette,
  size = 'sm',
  label,
  className,
  style,
}: {
  /** Per-status values; a missing status (e.g. `in_review` of a subtask) counts 0. */
  values: Partial<Record<Status, number>>;
  palette: StatusStackPalette;
  size?: StatusStackSize;
  /** Accessible name (`role="img"`) and tooltip, e.g. the per-status breakdown. */
  label?: string;
  className?: string;
  style?: CSSProperties;
}) {
  const widths: Partial<Record<Status, number>> = stackWidths(values as Record<Status, number>);
  const empty = STATUS_ORDER.every((s) => !widths[s]);
  const name = label;
  const bar = (
    <div
      className={cn('flex w-full gap-[2px] overflow-hidden rounded-[4px]', SIZES[size], empty && 'bg-line', className)}
      aria-label={name || undefined}
      role={name ? 'img' : undefined}
      style={style}
    >
      {STATUS_ORDER.map((s) =>
        (widths[s] ?? 0) > 0 ? (
          <div key={s} data-status={s} className={STATUS_STYLE[s].bar[palette]} style={{ width: `${widths[s]}%` }} />
        ) : null,
      )}
    </div>
  );
  return <Tip content={name}>{bar}</Tip>;
}
