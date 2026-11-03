import type { TaskBudget } from '@awm/shared';
import { NumberTicker } from '@/components/ui/NumberTicker';
import { formatUsd } from '@/lib/tasks/effort';
import { cn } from '@/lib/utils';

/** Tone of a budget: amber from 80%, red from 100% (the server's warning thresholds, CONTRACT "Budgets"). */
export function budgetTone(pct: number): 'ok' | 'warn' | 'over' {
  return pct >= 100 ? 'over' : pct >= 80 ? 'warn' : 'ok';
}

const FILL = { ok: 'bg-accent', warn: 'bg-amber', over: 'bg-red' } as const;
const TEXT = { ok: 'text-muted', warn: 'text-amber-text', over: 'text-red-text' } as const;

const USD_FORMAT: Intl.NumberFormatOptions = { style: 'currency', currency: 'USD' };

/** Compact budget progress for the task page: a thin bar (capped at 100% wide) and `$4.10 of $5.00 (82%)`. */
export function BudgetBar({ budget, className }: { budget: TaskBudget; className?: string }) {
  const tone = budgetTone(budget.pct);
  const width = Math.min(100, Math.max(0, budget.pct));
  return (
    <div
      className={cn('flex flex-col gap-1', className)}
      data-testid="task-budget"
      data-tone={tone}
      role="progressbar"
      aria-label="Budget used"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.min(100, budget.pct)}
    >
      <div className="h-1 overflow-hidden rounded-full bg-line">
        <div className={cn('h-full rounded-full', FILL[tone])} style={{ width: `${width}%` }} />
      </div>
      <span className={cn('font-mono text-[11px] tabular-nums', TEXT[tone])}>
        <NumberTicker value={budget.spent} format={USD_FORMAT} /> of {formatUsd(budget.limit)} ({budget.pct}%)
      </span>
    </div>
  );
}
