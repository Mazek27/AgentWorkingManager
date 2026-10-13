import type { MentionSpan } from '@/lib/comments/mentions';

/** Minimal mdast node shape (only what the transform touches). */
interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}

export const MENTION_CLASS = 'rounded bg-chip px-1 font-medium text-accent-text';

function split(node: MdNode, spans: readonly MentionSpan[]): MdNode[] | null {
  const from = node.position?.start.offset;
  const to = node.position?.end.offset;
  const value = node.value ?? '';
  // Escapes / entities make the text shorter than its source: offsets no longer line up, so leave it alone.
  if (from === undefined || to === undefined || to - from !== value.length) return null;
  const parts: MdNode[] = [];
  let at = 0;
  for (const s of spans) {
    if (s.start < from || s.end > to) continue;
    if (s.start - from > at) parts.push({ type: 'text', value: value.slice(at, s.start - from) });
    parts.push({
      type: 'mention',
      data: { hName: 'span', hProperties: { className: MENTION_CLASS } },
      children: [{ type: 'text', value: value.slice(s.start - from, s.end - from) }],
    });
    at = s.end - from;
  }
  if (!parts.length) return null;
  if (at < value.length) parts.push({ type: 'text', value: value.slice(at) });
  return parts;
}

function walk(node: MdNode, spans: readonly MentionSpan[]) {
  if (!node.children) return;
  const next: MdNode[] = [];
  for (const child of node.children) {
    if (child.type === 'text') next.push(...(split(child, spans) ?? [child]));
    else {
      walk(child, spans);
      next.push(child);
    }
  }
  node.children = next;
}

/** remark plugin: wraps the `@name` ranges `spans` (offsets into the source) of text nodes in a highlighted span. */
export function remarkMentions(spans: readonly MentionSpan[]) {
  return (tree: unknown) => {
    if (spans.length) walk(tree as MdNode, spans);
  };
}
