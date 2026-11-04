import { useMemo } from 'react';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { AgentTreeCard, branchToggleText } from '@/components/agents/AgentTreeCard';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/Collapsible';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import {
  type AgentTreeNode,
  buildAgentTree,
  parseFolded,
  pruneAgentTree,
  serializeFolded,
  toggleFolded,
} from '@/lib/agents/agentTree';

function Branch({
  node,
  rowOf,
  now,
  folded,
  onToggle,
}: {
  node: AgentTreeNode<AgentRowData['agent']>;
  rowOf: (id: string) => AgentRowData;
  now: number;
  folded: ReadonlySet<string>;
  onToggle: (id: string) => void;
}) {
  const { agent } = node;
  const hasChildren = node.children.length > 0;
  const isFolded = hasChildren && folded.has(agent.id);
  const summary = branchToggleText(node.rollup);
  const toggle = hasChildren ? (
    <CollapsibleTrigger aria-label={`${isFolded ? 'Expand' : 'Fold'} the branch of ${agent.name}: ${summary}`}>
      <span className="font-mono text-xs font-normal text-fg-body">{summary}</span>
    </CollapsibleTrigger>
  ) : undefined;
  const card = (
    <AgentTreeCard
      row={rowOf(agent.id)}
      rollup={node.rollup}
      finished={node.finished}
      ownCostUsd={node.ownCostUsd}
      now={now}
      toggle={toggle}
      folded={isFolded}
    />
  );
  if (!hasChildren) return card;
  return (
    <Collapsible open={!isFolded} onOpenChange={() => onToggle(agent.id)}>
      {card}
      <CollapsibleContent animated>
        <ul
          aria-label={`Agents started by ${agent.name}`}
          className="ml-4 flex flex-col gap-2 border-l border-line pt-2 pl-4"
        >
          {node.children.map((c) => (
            <li
              key={c.agent.id}
              className="relative before:absolute before:top-5 before:-left-4 before:h-px before:w-4 before:bg-line"
            >
              <Branch node={c} rowOf={rowOf} now={now} folded={folded} onToggle={onToggle} />
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * The agent tree (`/agents?view=tree`): who started whom (`parentAgentId`), one card per agent with state, task, time
 * and cost, connector lines between a parent and its children, and a roll-up of cost / agents per branch. A branch
 * folds to one line (`CollapsibleContent animated`); the folded ids live in `?folded=a,b` (replace navigation), so a reload keeps the view.
 */
export function AgentTree({
  rows,
  costOf,
  now,
  isShown,
}: {
  /** Every agent of the tree, the removed ones included: the branches are built from all of them. */
  rows: readonly AgentRowData[];
  /** Which agents get a card (state filter, `Show removed`); the others stay in the branch totals. */
  isShown?: (agent: AgentRowData['agent']) => boolean;
  /** Measured cost of one agent in USD. */
  costOf: (agentId: string) => number | null | undefined;
  now: number;
}) {
  const [foldedParam, setFoldedParam] = useSearchParamState('folded', (raw) => serializeFolded(parseFolded(raw)), {
    default: '',
  });
  const folded = useMemo(() => parseFolded(foldedParam), [foldedParam]);
  const byId = new Map(rows.map((r) => [r.agent.id, r]));
  const built = buildAgentTree(
    rows.map((r) => r.agent),
    { costOf, now },
  );
  const roots = isShown ? pruneAgentTree(built, isShown) : built;
  if (roots.length === 0) return <p className="text-sm text-muted">No agents right now.</p>;
  return (
    <ul aria-label="Agent tree" className="flex flex-col gap-3">
      {roots.map((n) => (
        <li key={n.agent.id}>
          <Branch
            node={n}
            rowOf={(id) => byId.get(id)!}
            now={now}
            folded={folded}
            onToggle={(id) => setFoldedParam(serializeFolded(toggleFolded(folded, id)))}
          />
        </li>
      ))}
    </ul>
  );
}
