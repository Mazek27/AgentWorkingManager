import type { ReactNode } from 'react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/Collapsible';
import { ShimmerText } from '@/components/ui/Skeleton';
import { type ToolCallLike, toolCallGroupLabel, toolCallTotals } from '@/lib/agents/toolCalls';
import { cn } from '@/lib/utils';

export interface ToolCallGroupProps {
  /** The calls of the group (status + ms), for the header totals. */
  calls: readonly ToolCallLike[];
  /** The ToolCallCards. */
  children: ReactNode;
  /** Header text instead of `Used N tools · M failed · total`. */
  label?: string;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

/**
 * A folded list of tool calls (affectUI `ToolCallGroup`): the header says `Used 3 tools · 2 failed · 2.4s` (or
 * `Using tools…` with a shimmer while one runs), the body lists the ToolCallCards. `data-running` / `data-failed` expose
 * the state for styling and tests.
 */
export function ToolCallGroup({
  calls,
  children,
  label,
  defaultOpen,
  open,
  onOpenChange,
  className,
}: ToolCallGroupProps) {
  const totals = toolCallTotals(calls);
  const text = label ?? toolCallGroupLabel(totals);
  return (
    <Collapsible
      defaultOpen={defaultOpen}
      open={open}
      onOpenChange={onOpenChange}
      data-running={totals.running ? '' : undefined}
      data-failed={totals.failed > 0 ? totals.failed : undefined}
      className={cn('flex min-w-0 flex-col gap-1.5', className)}
    >
      <CollapsibleTrigger className="self-start text-xs font-medium text-muted">
        {totals.running ? <ShimmerText>{text}</ShimmerText> : <span>{text}</span>}
      </CollapsibleTrigger>
      <CollapsibleContent animated className="flex flex-col gap-1">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}
