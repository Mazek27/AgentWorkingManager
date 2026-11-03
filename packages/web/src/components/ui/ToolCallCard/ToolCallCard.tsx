import { Collapsible as CollapsiblePrimitive } from 'radix-ui';
import { type ReactNode, useState } from 'react';
import { Collapsible, CollapsibleContent } from '@/components/ui/Collapsible';
import { useStopwatch } from '@/hooks/useStopwatch';
import { type ToolCallCardStatus, toolCallStatusText, toolDisplayName } from '@/lib/agents/toolCalls';
import { formatDuration } from '@/lib/motion';
import { cn } from '@/lib/utils';

export interface ToolCallCardProps {
  /** Tool name (`Read`, `mcp__awm__claim_task`); shown in mono, MCP tools by their short name. */
  name: string;
  /** Short safe hint (file name, command verb); never arguments or results. */
  summary?: string;
  status: ToolCallCardStatus;
  /** Final duration in ms (null = unknown); a running call measures from `startedAt`. */
  ms?: number | null;
  /** Epoch ms or ISO string the live stopwatch counts from while `running`. */
  startedAt?: number | string | null;
  icon?: ReactNode;
  /** Initially open; default: open when the call failed (`openOnError`). */
  defaultOpen?: boolean;
  /** Open by itself on failure (default true). */
  openOnError?: boolean;
  className?: string;
}

/** Wrench tile glyph (default icon). */
function WrenchIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      className="size-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
    >
      <path
        d="M10.2 2.2a3.2 3.2 0 0 0-3.9 4.2L2.4 10.3a1.3 1.3 0 0 0 1.8 1.8l3.9-3.9a3.2 3.2 0 0 0 4.2-3.9l-1.9 1.9-1.6-.4-.4-1.6z"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function StatusGlyph({ status }: { status: ToolCallCardStatus }) {
  if (status === 'running') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true" className="size-3.5 text-accent motion-safe:animate-spin">
        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
        <path d="M14 8a6 6 0 0 0-6-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
    );
  }
  if (status === 'error') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true" className="size-3.5 text-red-text">
        <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="size-3.5 text-green-deep">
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

/** Live `1.2s` while running (100 ms ticks via useStopwatch). */
function RunningTime({ startedAt }: { startedAt: number | string | null | undefined }) {
  const elapsed = useStopwatch(startedAt, true);
  return <span className="tabular-nums">{formatDuration(elapsed)}</span>;
}

/**
 * One tool call on one line (affectUI `tool-call-card`): icon tile, mono tool name, the short summary and the status
 * (spinner + live stopwatch while running, drawn check + duration, or `Failed`). The header is a disclosure button;
 * the body holds only the full name, the summary and the outcome, since the trace never carries arguments or results
 * (CONTRACT "Tool-call trace"). Opens by itself when the call failed (`openOnError`). The status is announced through
 * an sr-only live region.
 */
export function ToolCallCard({
  name,
  summary = '',
  status,
  ms = null,
  startedAt,
  icon,
  defaultOpen,
  openOnError = true,
  className,
}: ToolCallCardProps) {
  const [open, setOpen] = useState(defaultOpen ?? (openOnError && status === 'error'));
  const display = toolDisplayName(name);
  const statusText = toolCallStatusText(status, ms);
  const announce =
    status === 'running' ? `${display} running` : status === 'error' ? `${display} failed` : `${display} finished`;
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-status={status}
      className={cn('rounded-ctl border border-line bg-surface', status === 'error' && 'border-red-text/40', className)}
    >
      <CollapsiblePrimitive.Trigger
        className="group flex w-full min-w-0 cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        aria-label={`${display}${summary ? `: ${summary}` : ''}`}
      >
        <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-col-bg text-muted">
          {icon ?? <WrenchIcon />}
        </span>
        <span className="shrink-0 font-mono text-xs font-semibold">{display}</span>
        <span className="min-w-0 flex-1 truncate text-muted">{summary}</span>
        <span
          className={cn(
            'flex shrink-0 items-center gap-1 text-xs',
            status === 'error' ? 'font-semibold text-red-text' : 'text-muted',
          )}
        >
          <StatusGlyph status={status} />
          {status === 'running' ? <RunningTime startedAt={startedAt} /> : statusText}
        </span>
      </CollapsiblePrimitive.Trigger>
      <CollapsibleContent animated className="border-t border-divider px-2.5 py-2 text-xs text-muted">
        <p className="break-words">
          <span className="font-mono text-fg-body">{name}</span>
          {summary ? ` · ${summary}` : ''}
        </p>
        {status !== 'running' && (
          <p>{status === 'error' ? 'Failed' : ms === null ? 'Finished' : `Finished in ${formatDuration(ms)}`}</p>
        )}
      </CollapsibleContent>
      <span className="sr-only" role="status" aria-live="polite">
        {announce}
      </span>
    </Collapsible>
  );
}
