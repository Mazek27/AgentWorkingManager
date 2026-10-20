import { type KeyboardEvent, type MouseEvent, memo, type PointerEvent } from 'react';
import { useLinkClickHandler } from 'react-router';
import { StatusBadge } from '@/components/common/StatusBadge';
import { PriorityBadge } from '@/components/tasks/PriorityBadge';
import { Badge } from '@/components/ui/Badge';
import { cardVariants } from '@/components/ui/Card';
import { Tip } from '@/components/ui/Tooltip';
import { taskHref } from '@/lib/nav/hrefs';
import {
  type GraphNode as GraphNodeData,
  handleKeyLabel,
  handleTip,
  NODE_H,
  NODE_W,
  pickLabel,
} from '@/lib/tasks/graphLayout';
import { statusLabel } from '@/lib/tasks/status';
import { cn } from '@/lib/utils';

/** "+N" marker text and tooltip: prerequisites that are not in this view. */
export function hiddenEdgesTip(n: number): string {
  return `${n} ${n === 1 ? 'prerequisite' : 'prerequisites'} outside this view`;
}

/** Chip text and tooltip of a done node without a handoff summary (as on the board's cards). */
const NO_HANDOFF = 'no handoff';
const NO_HANDOFF_TIP = 'Done without a handoff summary';

/** The outline rings around a node: needs input (purple, inside) and orphaned (red dashed, outside). */
export type NodeOutline = 'needs-input' | 'orphaned';

const OUTLINE: Record<NodeOutline, { label: string; tip: string }> = {
  'needs-input': { label: 'needs input', tip: 'Needs input: an open question waits for an answer' },
  orphaned: { label: 'orphaned', tip: 'Orphaned: its agent stopped responding' },
};

/** Tooltip of an outline ring (its meaning; the link's `aria-label` names it too). */
export function outlineTip(kind: NodeOutline): string {
  return OUTLINE[kind].tip;
}

export interface GraphNodeCardProps {
  node: GraphNodeData;
  /** The pointer is over this node while dragging a new edge (accent border). */
  dropTarget?: boolean;
  /** Pointer down on the drag handle (right edge): starts a new edge from this task. */
  onHandlePointerDown?: (id: string, e: PointerEvent<HTMLElement>) => void;
  /** The prerequisite picked with the keyboard (Enter on a handle): the node then picks the dependent instead of navigating. */
  pickFrom?: string | null;
  /** The picked prerequisite's task key (read out instead of its id). */
  pickFromKey?: string | null;
  /** Enter / Space on the handle, or activating the node while `pickFrom` is set (the page's keyboard connect). */
  onPick?: (id: string) => void;
}

/**
 * One task of the dependency graph: an HTML card placed absolutely at `node.x / node.y` (NODE_W x NODE_H) over the
 * graph's SVG edge layer. The card is a link to the task page (client-side navigation; Enter works too) with the key,
 * the title (one line, truncated by CSS) and the chip row (Priority square for P0 / P1, State chip, the amber
 * "no handoff" chip of a done task without a handoff summary as on the board's cards, Data ring `N blocks`; whole
 * chips that do not fit drop off the end). Around
 * it the outline rings for needs input (purple) and orphaned (red dashed; both = purple inside, red dashed outside), each with a tooltip and named in the link's label; the "+N" marker for dependencies outside the
 * view, and the drag handle on the right edge that makes another task wait for this one (a button too: Enter picks
 * this task as the prerequisite, then Enter on another node picks the dependent). `data-node-id` on the outer box is
 * what a drag's drop lookup finds (`nodeIdAt`); `data-critical` marks the critical path.
 */
function GraphNodeCardView({
  node,
  dropTarget = false,
  onHandlePointerDown,
  pickFrom = null,
  pickFromKey = null,
  onPick,
}: GraphNodeCardProps) {
  const { task, critical, hiddenEdges } = node;
  const href = taskHref(task);
  const onLinkClick = useLinkClickHandler(href);
  const picked = pickFrom === task.id;
  const picking = pickFrom !== null && !picked;
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!picking) return onLinkClick(e);
    e.preventDefault();
    onPick?.(task.id);
  };
  const onHandleKeyDown = (e: KeyboardEvent<HTMLSpanElement>) => {
    // The focused handle's tooltip takes the page's Esc (Radix dismisses it and prevents the default), so the handle
    // cancels a running pick itself: picking the prerequisite again cancels (`keyConnectStep`).
    if (e.key === 'Escape' && pickFrom !== null) {
      onPick?.(pickFrom);
      return;
    }
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    onPick?.(task.id);
  };
  const keyText = task.key ?? `#${task.id}`;
  const needsInput = task.openQuestions > 0;
  // Outer ring first, so the inner one (and the card) lies above it: each ring's visible band takes its own hover.
  const rings: Array<{ kind: NodeOutline; box: string }> = [];
  if (task.orphaned)
    rings.push({ kind: 'orphaned', box: needsInput ? '-inset-2 rounded-[18px]' : '-inset-1 rounded-[14px]' });
  if (needsInput) rings.push({ kind: 'needs-input', box: '-inset-1 rounded-[14px]' });
  // A done task without a handoff summary: the board's amber "no handoff" chip (TaskChips), named in the link's label.
  const noHandoff = task.status === 'done' && !task.hasHandoff;
  const label = [
    `${keyText} ${task.title} (${statusLabel(task.status)})`,
    ...(noHandoff ? [NO_HANDOFF] : []),
    ...rings.map((r) => OUTLINE[r.kind].label).reverse(),
  ].join(', ');

  return (
    <div
      data-node-id={task.id}
      data-critical={critical || undefined}
      className="absolute"
      style={{ left: node.x, top: node.y, width: NODE_W, height: NODE_H }}
    >
      {rings.map((r) => (
        <Tip key={r.kind} content={outlineTip(r.kind)}>
          <span
            aria-hidden="true"
            data-outline={r.kind}
            className={cn(
              'absolute border-2',
              r.box,
              r.kind === 'orphaned' ? 'border-dashed border-red' : 'border-purple',
            )}
          />
        </Tip>
      ))}
      <a
        href={href}
        onClick={onClick}
        aria-label={picking ? `${label}, ${pickLabel(pickFrom, pickFromKey)}` : label}
        className={cardVariants({
          radius: 'board',
          className: cn(
            'relative flex h-full w-full flex-col gap-1 overflow-hidden px-2.5 py-[9px] outline-none',
            'hover:border-accent focus-visible:border-accent focus-visible:ring-1 focus-visible:ring-accent',
            (dropTarget || picked) && 'border-accent ring-1 ring-accent',
          ),
        })}
      >
        <span className="font-mono text-[11px] leading-4 text-muted">{keyText}</span>
        <span className="truncate text-[13px] leading-[18px] font-semibold text-fg">{task.title}</span>
        {/* One chip-high wrapping row: a chip that does not fit wraps onto the hidden second line instead of being cut
            mid-word. "no handoff" sits before the Data ring, so on a 200px node the ring falls off first. */}
        <span data-chips="" className="flex h-[18px] flex-wrap items-center gap-1 overflow-hidden">
          {(task.priority === 'p0' || task.priority === 'p1') && <PriorityBadge priority={task.priority} />}
          <StatusBadge status={task.status} />
          {noHandoff && (
            <Badge tone="amber" tip={NO_HANDOFF_TIP}>
              {NO_HANDOFF}
            </Badge>
          )}
          {node.blocks > 0 && (
            <Badge mono ring>
              {node.blocks} {node.blocks === 1 ? 'block' : 'blocks'}
            </Badge>
          )}
        </span>
      </a>
      {hiddenEdges > 0 && (
        <Badge
          role="img"
          aria-label={hiddenEdgesTip(hiddenEdges)}
          tip={hiddenEdgesTip(hiddenEdges)}
          className="absolute top-2 right-2.5"
        >
          +{hiddenEdges}
        </Badge>
      )}
      <Tip content={handleTip} side="right">
        <span
          data-handle={task.id}
          role="button"
          tabIndex={0}
          aria-pressed={picked}
          aria-label={handleKeyLabel(task.id, picked, task.key)}
          className={cn(
            'absolute top-1/2 right-0 size-3 translate-x-1/2 -translate-y-1/2 cursor-crosshair touch-none rounded-full border-[1.5px] outline-none hover:border-accent hover:bg-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1',
            picked ? 'border-accent bg-accent' : 'border-muted bg-surface',
          )}
          onPointerDown={(e) => onHandlePointerDown?.(task.id, e)}
          onKeyDown={onHandleKeyDown}
        />
      </Tip>
    </div>
  );
}

/** Memoised: while a drag runs the page re-renders on every pointermove, the nodes only when their props change. */
export const GraphNodeCard = memo(GraphNodeCardView);
