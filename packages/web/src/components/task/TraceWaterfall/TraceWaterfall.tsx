import type { TaskTrace, TraceEffort, TraceNode } from '@awm/shared';
import { useTaskTrace } from '@/api/queries';
import { TaskSection } from '@/components/task/TaskSection';
import { Badge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/Collapsible';
import { Tip } from '@/components/ui/Tooltip';
import { useStopwatch } from '@/hooks/useStopwatch';
import { BADGE_RING_CLASSES, BADGE_TONE_CLASSES } from '@/lib/common/tones';
import { absoluteTime } from '@/lib/format';
import { formatDuration } from '@/lib/motion';
import { formatTokens, formatUsd } from '@/lib/tasks/effort';
import { modelTier } from '@/lib/tasks/models';
import {
  axisTicks,
  barRect,
  foldedSummary,
  hasOpenNode,
  nodeDurationMs,
  percentAt,
  slowestStepId,
  type TraceDomain,
  traceDomain,
} from '@/lib/trace/trace';
import { cn } from '@/lib/utils';

/** `12k in · 3.4k out · $0.12` (cache reads in the tooltip only); empty without tokens and cost. */
function effortText(e: Pick<TraceEffort, 'inputTokens' | 'outputTokens' | 'costUsd'> | null): string {
  if (!e) return '';
  const parts: string[] = [];
  if (e.inputTokens || e.outputTokens)
    parts.push(`${formatTokens(e.inputTokens)} in`, `${formatTokens(e.outputTokens)} out`);
  if (e.costUsd !== null) parts.push(formatUsd(e.costUsd));
  return parts.join(' · ');
}

/** Full numbers of a bar (tooltip). */
function barTip(n: TraceNode, ms: number): string {
  const lines = [
    `${n.taskKey ? `${n.taskKey} ` : ''}${n.title}`,
    `Status: ${n.status.replace('_', ' ')}${n.agentName ? ` · ${n.agentName}` : ''}`,
    `Started ${absoluteTime(n.start)}${n.end ? `, ended ${absoluteTime(n.end)}` : ' (still running)'}`,
    `Duration: ${formatDuration(ms)}`,
  ];
  const e = n.effort;
  if (e) {
    lines.push(
      `Tokens: ${e.inputTokens.toLocaleString('en-US')} in · ${e.outputTokens.toLocaleString('en-US')} out · ${e.cacheReadTokens.toLocaleString('en-US')} cache read`,
      `Model: ${e.model ?? 'unknown'}`,
      `Cost: ${e.costUsd === null ? 'unpriced' : formatUsd(e.costUsd)}`,
    );
  }
  return lines.join('\n');
}

interface Ctx {
  domain: TraceDomain;
  nowMs: number;
  slowest: string | null;
}

function Bar({ node, ctx }: { node: TraceNode; ctx: Ctx }) {
  const { left, width } = barRect(node, ctx.domain, ctx.nowMs);
  const ms = nodeDurationMs(node, ctx.nowMs);
  const tier = modelTier(node.effort?.model);
  const tone = tier ?? 'neutral';
  const text = effortText(node.effort);
  const alignRight = left + width / 2 > 60;
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <div
        className="h-4 truncate whitespace-nowrap text-[11px] leading-4 text-muted"
        style={
          alignRight ? { paddingRight: `${100 - left - width}%`, textAlign: 'right' } : { paddingLeft: `${left}%` }
        }
      >
        {text}
      </div>
      <div className="relative h-3">
        <Tip content={barTip(node, ms)}>
          <div
            tabIndex={0}
            role="img"
            aria-label={`${node.title}, ${formatDuration(ms)}${node.end === null ? ', running' : ''}${text ? `, ${text}` : ''}`}
            data-bar={node.id}
            data-open={node.end === null ? 'true' : undefined}
            className={cn(
              'absolute inset-y-0 rounded-seg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
              BADGE_TONE_CLASSES[tone],
              BADGE_RING_CLASSES[tone],
              node.kind === 'task' && 'opacity-80',
              ctx.slowest === node.id && 'ring-2 ring-amber',
            )}
            style={{ left: `${left}%`, width: `${width}%` }}
          />
        </Tip>
      </div>
    </div>
  );
}

function RowLabel({ node, ctx, foldable }: { node: TraceNode; ctx: Ctx; foldable: boolean }) {
  const summary = foldedSummary(node);
  const title = (
    <span className="min-w-0 truncate">
      {node.taskKey && <span className="mr-1 font-mono text-xs text-muted">{node.taskKey}</span>}
      {node.title}
    </span>
  );
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <div className="flex min-w-0 items-center gap-1.5 text-[13px]">
        {foldable ? (
          <CollapsibleTrigger
            className="min-w-0 flex-row-reverse font-normal"
            aria-label={`Sub-steps of ${node.title}`}
          >
            {title}
          </CollapsibleTrigger>
        ) : (
          title
        )}
        {ctx.slowest === node.id && (
          <Badge tone="amber" mono ring tip="The longest step of this task">
            slowest
          </Badge>
        )}
      </div>
      <div className="truncate text-[11px] text-muted">
        {[
          node.agentName,
          formatDuration(nodeDurationMs(node, ctx.nowMs)),
          summary
            ? `${summary.count} sub-step${summary.count === 1 ? '' : 's'}${summary.open ? `, ${summary.open} running` : ''}`
            : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      </div>
    </div>
  );
}

const ROW = 'grid grid-cols-[minmax(120px,200px)_minmax(0,1fr)] items-center gap-3';

function TraceRow({ node, ctx, depth }: { node: TraceNode; ctx: Ctx; depth: number }) {
  const foldable = node.children.length > 0;
  const row = (
    <div
      className={cn(ROW, 'px-4 py-2')}
      data-row={node.id}
      style={depth ? { paddingLeft: 16 + depth * 20 } : undefined}
    >
      <RowLabel node={node} ctx={ctx} foldable={foldable} />
      <Bar node={node} ctx={ctx} />
    </div>
  );
  if (!foldable) return <li>{row}</li>;
  return (
    <li>
      <Collapsible>
        {row}
        <CollapsibleContent animated>
          <ul className="divide-y divide-divider border-t border-divider bg-chip/40">
            {node.children.map((c) => (
              <TraceRow key={c.id} node={c} ctx={ctx} depth={depth + 1} />
            ))}
          </ul>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

/**
 * The waterfall itself: a bar per step on one time axis, tokens and cost above it, the slowest step marked, a "now"
 * line with growing bars while steps run. `nowMs` pins the clock (tests); otherwise a stopwatch ticks while open.
 */
export function TraceWaterfallView({ trace, nowMs: pinned }: { trace: TaskTrace; nowMs?: number }) {
  const open = hasOpenNode(trace.nodes);
  const elapsed = useStopwatch(trace.now, open && pinned === undefined);
  const nowMs = pinned ?? Date.parse(trace.now) + elapsed;
  const domain = traceDomain(trace.nodes, nowMs);
  if (!domain) return null;
  const ctx: Ctx = { domain, nowMs, slowest: slowestStepId(trace.nodes, nowMs) };
  const ticks = axisTicks(domain);
  return (
    <Card className="overflow-hidden">
      <div className={cn(ROW, 'border-b border-divider px-4 py-1.5 text-[11px] text-muted')}>
        <span>Step</span>
        <div className="relative h-4" aria-hidden="true">
          {ticks.map((t, i) => (
            <span
              key={t.pct}
              className="absolute whitespace-nowrap"
              style={i === ticks.length - 1 ? { right: 0 } : { left: `${t.pct}%` }}
            >
              {i === 0 ? '0' : `+${formatDuration(t.offsetMs)}`}
            </span>
          ))}
        </div>
      </div>
      <div className="relative">
        {open && (
          <div className={cn(ROW, 'pointer-events-none absolute inset-0 px-4')} aria-hidden="true">
            <span />
            <div className="relative h-full">
              <div
                data-now-line
                className="absolute inset-y-0 w-px bg-accent"
                style={{ left: `${percentAt(nowMs, domain)}%` }}
              >
                {/* left of the line: now is the axis end, and the card clips whatever sticks out */}
                <span className="absolute -top-0.5 right-full mr-1 text-[10px] text-accent-text">now</span>
              </div>
            </div>
          </div>
        )}
        <ul className="divide-y divide-divider">
          {trace.nodes.map((n) => (
            <TraceRow key={n.id} node={n} ctx={ctx} depth={0} />
          ))}
        </ul>
      </div>
    </Card>
  );
}

/**
 * Section "Trace" of the task page (CONTRACT "Task trace"): the task's steps and child tasks on a time axis with
 * tokens, model and cost per step. Hidden while the task has no timed steps.
 */
export function TraceWaterfall({ taskId }: { taskId: string }) {
  const trace = useTaskTrace(taskId);
  const data = trace.data;
  if (!data || data.nodes.length === 0) return null;
  return (
    <TaskSection headingId="trace-heading" title="Trace">
      <TraceWaterfallView trace={data} />
    </TaskSection>
  );
}
