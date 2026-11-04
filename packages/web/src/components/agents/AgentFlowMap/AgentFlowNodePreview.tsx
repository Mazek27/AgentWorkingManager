import { flowNodeName } from '@/components/agents/AgentFlowNode';
import { AgentPreview, type AgentPreviewChild } from '@/components/agents/AgentPreview';
import type { AgentRowData } from '@/components/agents/AgentRow';
import type { AgentTreeNode } from '@/lib/agents/agentTree';

type RowAgent = AgentRowData['agent'];

/** The direct children of a node as the Branch section lists them, costliest branch first. */
export function previewBranch(
  node: AgentTreeNode<RowAgent>,
  stateOf: (agent: RowAgent) => AgentRowData['state'],
): AgentPreviewChild[] {
  return [...node.children]
    .sort((a, b) => b.rollup.costUsd - a.rollup.costUsd)
    .map((c) => ({
      id: c.agent.id,
      name: flowNodeName(c.agent.name, c.agent.parentAgentId !== null),
      state: stateOf(c.agent),
      finished: c.agent.removedAt !== null,
      costUsd: c.rollup.costUsd,
    }));
}

/**
 * The content of the open flow-map node. The map mounts this for the open node only, so the data the preview needs
 * beyond the rows (task detail, tool calls, the question's actions, controls) is loaded here, with hooks, and never for
 * a closed node.
 */
export function AgentFlowNodePreview({
  node,
  row,
  now,
  traceOn,
  stateOf,
  onOpenChild,
}: {
  node: AgentTreeNode<RowAgent>;
  row: AgentRowData;
  now: number;
  traceOn: boolean;
  stateOf: (agent: RowAgent) => AgentRowData['state'];
  onOpenChild?: (id: string) => void;
}) {
  return (
    <AgentPreview
      row={row}
      now={now}
      traceOn={traceOn}
      branch={previewBranch(node, stateOf)}
      ownCostUsd={node.ownCostUsd}
      branchCostUsd={node.rollup.costUsd}
      onOpenChild={onOpenChild}
      className="rounded-t-none border-0"
    />
  );
}
