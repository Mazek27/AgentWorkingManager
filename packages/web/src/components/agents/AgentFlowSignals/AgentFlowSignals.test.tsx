import { describe, expect, it } from 'vitest';
import type { FlowChange } from '@/lib/agents/flowChanges';
import { layoutFlow } from '@/lib/agents/flowLayout';
import { renderStatic } from '@/test/renderStatic';
import { AgentFlowSignals } from './AgentFlowSignals';
import { buildSignal } from './signals';

const layout = layoutFlow([{ id: 'project:p', children: [{ id: 'a', children: [{ id: 'b', children: [] }] }] }]);
const link = (id: string) => layout.links.find((l) => l.id === id);
const change = (over: Partial<FlowChange>): FlowChange => ({
  key: 'k',
  kind: 'spawn',
  agentId: 'b',
  parentId: 'a',
  projectId: 'p',
  path: ['a', 'b'],
  receiverId: 'b',
  ...over,
});

describe('buildSignal', () => {
  it('spawn of a child: one hop and the ring after it', () => {
    const s = buildSignal(change({}), layout);
    expect(s?.hops).toHaveLength(1);
    expect(s?.hops[0]?.path).toBe(link('a>b')?.path);
    expect(s?.ring?.delayMs).toBe(550);
  });

  it('spawn of a root starts on the project tile', () => {
    const s = buildSignal(change({ agentId: 'a', parentId: null, path: ['a'], receiverId: 'a' }), layout);
    expect(s?.hops.map((h) => h.path)).toEqual([link('project:p>a')?.path]);
  });

  it('ask climbs backward to the tile', () => {
    const s = buildSignal(change({ kind: 'ask', path: ['b', 'a'], receiverId: 'a' }), layout);
    expect(s?.hops.map((h) => h.path)).toEqual([link('a>b')?.reversePath, link('project:p>a')?.reversePath]);
  });

  it('finish keeps the delays once the link of the gone node is missing', () => {
    const gone = layoutFlow([{ id: 'project:p', children: [{ id: 'a', children: [] }] }]);
    const c = change({ kind: 'finish', path: ['b', 'a'], receiverId: 'a' });
    expect(buildSignal(c, layout)?.hops.map((h) => h.delayMs)).toEqual([0, 550]);
    expect(buildSignal(c, gone)?.hops.map((h) => h.delayMs)).toEqual([550]);
  });

  it('gives null when nothing is left to show', () => {
    expect(buildSignal(change({ agentId: 'x', parentId: 'x', path: ['x'], receiverId: null }), layout)).toBeNull();
  });
});

describe('AgentFlowSignals', () => {
  it('renders nothing without signals, and finite dot and ring with one', () => {
    expect(renderStatic(<AgentFlowSignals signals={[]} />)).toBe('');
    const s = buildSignal(change({}), layout);
    const html = renderStatic(<AgentFlowSignals signals={s ? [s] : []} />);
    expect(html).toContain('awm-signal-dot');
    expect(html).toContain('awm-node-ring');
    expect(html).not.toContain('infinite');
  });
});
