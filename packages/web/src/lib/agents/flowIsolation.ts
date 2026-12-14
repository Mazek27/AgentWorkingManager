/**
 * Branch isolation on the flow map: the ids that stay undimmed when one node is opened, which are the node, its whole
 * sub-tree and the path of ancestors up to the project tile. Pure.
 */
export function isolationSet(nodes: readonly { id: string; parentId: string | null }[], rootId: string): Set<string> {
  const parentOf = new Map(nodes.map((n) => [n.id, n.parentId] as const));
  if (!parentOf.has(rootId)) return new Set();
  const keep = new Set<string>();
  for (let id: string | null | undefined = rootId; id && !keep.has(id); id = parentOf.get(id)) keep.add(id);
  // Sub-tree: only the node itself is walked down from, the ancestors keep just their line.
  const down = new Set([rootId]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const n of nodes) {
      if (n.parentId !== null && down.has(n.parentId) && !down.has(n.id)) {
        down.add(n.id);
        keep.add(n.id);
        grew = true;
      }
    }
  }
  return keep;
}
