import { useMemo } from 'react';
import { AgentFlowNodePreview } from '@/components/agents/AgentFlowMap/AgentFlowNodePreview';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { Cost, STATE_UI } from '@/components/agents/AgentTreeCard';
import { LiveDot } from '@/components/common/LiveDot';
import { Badge } from '@/components/ui/Badge';
import { Collapsible, CollapsibleContent } from '@/components/ui/Collapsible';
import { Icon } from '@/components/ui/Icon';
import { Sheet, SheetClose, SheetContent } from '@/components/ui/Sheet';
import { WorkingPill } from '@/components/ui/WorkingPill';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import { agentPhase, showsWorkingPill } from '@/lib/agents/agentPhase';
import { agentRowStateTitle } from '@/lib/agents/agents';
import {
  type AgentTreeNode,
  attentionChips,
  branchAttention,
  branchSummary,
  buildAgentTree,
  flowNodeName,
  forestAttention,
  parseFolded,
  pruneAgentTree,
  serializeFolded,
  toggleFolded,
} from '@/lib/agents/agentTree';
import { cn } from '@/lib/utils';
import { WindowedRow } from './WindowedRow';

type RowAgent = AgentRowData['agent'];

const PROJECT_PREFIX = 'project:';
/** Every tap target is at least 44px tall. */
const TAP = 'min-h-11';
const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';

function flatten(roots: readonly AgentTreeNode<RowAgent>[]): AgentTreeNode<RowAgent>[] {
  return roots.flatMap((r) => [r, ...flatten(r.children)]);
}

function Chips({ attention }: { attention: { waiting: number; stale: number } }) {
  return (
    <>
      {attentionChips(attention).map((c) => (
        <Badge key={c.kind} tone={c.kind === 'waiting' ? 'purple' : 'red'} className="shrink-0">
          {c.label}
        </Badge>
      ))}
    </>
  );
}

function FoldButton({ label, folded, onToggle }: { label: string; folded: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label={label}
      aria-expanded={!folded}
      className={cn(
        'flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-seg text-muted hover:bg-surface-hover',
        FOCUS,
      )}
    >
      <Icon name="chevron-down" className={cn('size-4 transition-transform', folded && '-rotate-90')} />
    </button>
  );
}

function AgentLine({
  node,
  rowOf,
  now,
  folded,
  onToggle,
  onOpen,
}: {
  node: AgentTreeNode<RowAgent>;
  rowOf: (id: string) => AgentRowData;
  now: number;
  folded: ReadonlySet<string>;
  onToggle: (id: string) => void;
  onOpen: (id: string) => void;
}) {
  const row = rowOf(node.agent.id);
  const { agent, state, task } = row;
  const name = flowNodeName(agent.name, agent.parentAgentId !== null);
  const ui = STATE_UI[state];
  const muted = state === 'stale' || agent.removedAt !== null;
  const hasChildren = node.children.length > 0;
  const isFolded = hasChildren && folded.has(agent.id);
  return (
    <li>
      <Collapsible open={!isFolded} onOpenChange={() => onToggle(agent.id)}>
        <WindowedRow>
          <div data-state={state} className="flex items-stretch rounded-board border border-line bg-surface">
            <button
              type="button"
              onClick={() => onOpen(agent.id)}
              aria-label={`Preview ${name}`}
              className={cn(
                TAP,
                'flex min-w-0 flex-1 cursor-pointer flex-col gap-1 rounded-board px-3 py-2 text-left',
                FOCUS,
                muted && 'text-muted',
              )}
            >
              <span className="flex min-w-0 items-center gap-2">
                <LiveDot
                  state={state}
                  label={agentRowStateTitle(agent, state, now)}
                  emphasis
                  seenAt={agent.lastSeenAt}
                />
                <span className="min-w-0 break-words font-semibold">{name}</span>
                {agent.role && (
                  <Badge tone="neutral" className="shrink-0">
                    {agent.role}
                  </Badge>
                )}
                <span className="ml-auto shrink-0">
                  <Cost usd={node.ownCostUsd} label={`Cost of ${name}`} />
                </span>
              </span>
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <span className={cn('shrink-0 font-semibold', ui.className)}>{ui.label}</span>
                {hasChildren && <span className="text-muted">{branchSummary(node.rollup)}</span>}
                {node.finished > 0 && <span className="text-muted">{node.finished} finished</span>}
                {isFolded && <Chips attention={branchAttention(node, (a) => rowOf(a.id).state)} />}
              </span>
              {task && showsWorkingPill(agent, task, now) && (
                <span className="flex w-full min-w-0">
                  <WorkingPill size="sm" label={agentPhase(agent, task, now).label} />
                </span>
              )}
            </button>
            {hasChildren && (
              <FoldButton
                label={`${isFolded ? 'Expand' : 'Fold'} the branch of ${name}`}
                folded={isFolded}
                onToggle={() => onToggle(agent.id)}
              />
            )}
          </div>
        </WindowedRow>
        {hasChildren && (
          <CollapsibleContent animated>
            <ul
              aria-label={`Agents started by ${name}`}
              className="m-0 ml-3 flex list-none flex-col gap-2 border-l border-line p-0 pt-2 pl-3"
            >
              {node.children.map((c) => (
                <AgentLine
                  key={c.agent.id}
                  node={c}
                  rowOf={rowOf}
                  now={now}
                  folded={folded}
                  onToggle={onToggle}
                  onOpen={onOpen}
                />
              ))}
            </ul>
          </CollapsibleContent>
        )}
      </Collapsible>
    </li>
  );
}

/**
 * The agent tree on a phone (`/agents?view=tree` below `md`): the map does not fit, so it is an indented outline,
 * grouped by project. Only a project with a shown agent is listed; a project is a foldable header
 * (`N agents · $cost`, waiting / stale chips) with its agents and subagents under it. Tapping an agent opens its
 * preview in a bottom sheet (`?open=<agentId>`); the sheet stays closed until then. Folds live in `?folded=` (project
 * headers as `project:<id>`), as in the flow map.
 */
export function AgentOutline({
  rows,
  projects,
  costOf,
  now,
  isShown,
}: {
  /** Every agent, the removed ones included: the branches are built from all of them. */
  rows: readonly AgentRowData[];
  /** Names and trace settings; only a project with a shown agent is listed. `toolTrace` absent = off, as on the project itself. */
  projects: readonly { id: string; name: string; toolTrace?: boolean }[];
  isShown?: (agent: RowAgent) => boolean;
  costOf: (agentId: string) => number | null | undefined;
  now: number;
}) {
  const [foldedParam, setFoldedParam] = useSearchParamState('folded', (raw) => serializeFolded(parseFolded(raw)), {
    default: '',
  });
  const folded = useMemo(() => parseFolded(foldedParam), [foldedParam]);
  const onToggle = (id: string) => setFoldedParam(serializeFolded(toggleFolded(folded, id)));
  const [openParam, setOpen] = useSearchParamState('open', (raw) => raw ?? '', { default: '' });

  const rowById = new Map(rows.map((r) => [r.agent.id, r]));
  const rowOf = (id: string) => rowById.get(id)!;
  const stateOf = (a: RowAgent) => rowOf(a.id).state;
  const byProject = new Map<string, AgentRowData[]>();
  for (const r of rows) {
    const list = byProject.get(r.agent.projectId);
    // Appended in place: copying the list per row is quadratic with thousands of removed agents.
    if (list) list.push(r);
    else byProject.set(r.agent.projectId, [r]);
  }
  const known = new Set(projects.map((p) => p.id));
  const all: { id: string; name: string; toolTrace?: boolean }[] = [
    ...projects,
    ...[...byProject.keys()]
      .filter((id) => !known.has(id))
      .map((id) => ({ id, name: byProject.get(id)?.[0]?.projectName || id })),
  ];
  const branches = all
    .map((p) => {
      const built = buildAgentTree(
        (byProject.get(p.id) ?? []).map((r) => r.agent),
        { costOf, now },
      );
      return { ...p, roots: isShown ? pruneAgentTree(built, isShown) : built };
    })
    .filter((b) => b.roots.length > 0);
  if (branches.length === 0) return <p className="text-sm text-muted">No agents right now.</p>;

  const open =
    openParam === '' ? null : (flatten(branches.flatMap((b) => b.roots)).find((n) => n.agent.id === openParam) ?? null);
  const openProject = open ? all.find((p) => p.id === open.agent.projectId) : undefined;
  const openRow = open ? rowOf(open.agent.id) : null;
  const openName = open ? flowNodeName(open.agent.name, open.agent.parentAgentId !== null) : '';

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <ul aria-label="Projects" className="m-0 flex list-none flex-col gap-3 p-0">
        {branches.map((b) => {
          const pid = `${PROJECT_PREFIX}${b.id}`;
          const agents = b.roots.reduce((s, r) => s + r.rollup.agents, 0);
          const cost = b.roots.reduce((s, r) => s + r.rollup.costUsd, 0);
          const isFolded = folded.has(pid);
          return (
            <li key={b.id}>
              <Collapsible open={!isFolded} onOpenChange={() => onToggle(pid)}>
                <div className={cn(TAP, 'flex items-stretch rounded-board border border-line bg-surface')}>
                  <div className="flex min-w-0 flex-1 flex-col justify-center gap-1 px-3 py-2">
                    <span className="min-w-0 break-words font-semibold">{b.name}</span>
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
                      {branchSummary({ agents, costUsd: cost })}
                      <Chips attention={forestAttention(b.roots, stateOf)} />
                    </span>
                  </div>
                  <FoldButton
                    label={`${isFolded ? 'Expand' : 'Fold'} the agents of ${b.name}`}
                    folded={isFolded}
                    onToggle={() => onToggle(pid)}
                  />
                </div>
                <CollapsibleContent animated>
                  <ul aria-label={`Agents of ${b.name}`} className="m-0 flex list-none flex-col gap-2 p-0 pt-2 pl-3">
                    {b.roots.map((n) => (
                      <AgentLine
                        key={n.agent.id}
                        node={n}
                        rowOf={rowOf}
                        now={now}
                        folded={folded}
                        onToggle={onToggle}
                        onOpen={setOpen}
                      />
                    ))}
                  </ul>
                </CollapsibleContent>
              </Collapsible>
            </li>
          );
        })}
      </ul>
      <Sheet open={open !== null} onOpenChange={(next) => !next && setOpen('')}>
        {open && openRow && (
          <SheetContent side="bottom" title={`Preview of ${openName}`}>
            <div className="flex items-center gap-2 border-b border-divider py-1 pl-4 pr-1">
              <LiveDot
                state={openRow.state}
                label={STATE_UI[openRow.state].label}
                emphasis
                seenAt={open.agent.lastSeenAt}
              />
              <span className="min-w-0 flex-1 break-words font-semibold">{openName}</span>
              <span className={cn('shrink-0 text-xs font-semibold', STATE_UI[openRow.state].className)}>
                {STATE_UI[openRow.state].label}
              </span>
              <SheetClose
                aria-label="Close preview"
                className={cn(
                  'flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-seg text-muted hover:bg-surface-hover',
                  FOCUS,
                )}
              >
                <Icon name="close" className="size-4" />
              </SheetClose>
            </div>
            {/* Pause / Stop, branch rows, trace rows and links are built for the 240px node: 44px targets here. */}
            <div className="[&_a]:inline-flex [&_a]:min-h-11 [&_a]:items-center [&_button]:min-h-11">
              <AgentFlowNodePreview
                node={open}
                row={openRow}
                now={now}
                touch
                // An unlisted project: nothing says the trace is off, as in the flow map.
                traceOn={openProject === undefined || openProject.toolTrace === true}
                stateOf={stateOf}
                onOpenChild={setOpen}
              />
            </div>
          </SheetContent>
        )}
      </Sheet>
    </div>
  );
}
