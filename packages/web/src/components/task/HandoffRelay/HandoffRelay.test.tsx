import type { TaskHandoff, TaskHandoffHistory } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { HandoffRelay, HandoffRelayView } from './HandoffRelay';

const NOW = Date.parse('2026-11-03T12:00:00.000Z');
const h = (id: string, agentName: string | null, remaining: string, changed = 'did things'): TaskHandoff => ({
  id,
  agentId: agentName ? `a-${id}` : null,
  agentName,
  userName: null,
  createdAt: '2026-11-03T11:00:00.000Z',
  changed,
  files: [],
  remaining,
});

describe('HandoffRelayView', () => {
  it('renders nothing for zero or one handoff', () => {
    expect(renderStatic(<HandoffRelayView handoffs={[]} now={NOW} />)).toBe('');
    expect(renderStatic(<HandoffRelayView handoffs={[h('1', 'alice', '- a')]} now={NOW} />)).toBe('');
  });

  it('draws one segment per agent in order with an arrow and the carried over / lost counts', () => {
    const html = renderStatic(
      <HandoffRelayView handoffs={[h('1', 'alice', '- tests\n- docs'), h('2', 'bob', '- tests')]} now={NOW} />,
    );
    expect(html.indexOf('alice')).toBeGreaterThan(-1);
    expect(html.indexOf('alice')).toBeLessThan(html.indexOf('bob'));
    expect(html).toContain('→');
    expect(html).toContain('carried over 1');
    expect(html).toContain('lost 1');
    expect(html).toContain('aria-label="lost 1, approximate"');
    expect(html).toContain('aria-expanded="false"');
  });

  it('lists the lost item in the expanded details, marked approximate', () => {
    const html = renderStatic(
      <HandoffRelayView
        handoffs={[h('1', 'alice', '- tests\n- docs'), h('2', null, '- tests')]}
        now={NOW}
        defaultOpen
      />,
    );
    expect(html).toContain('Lost (approximate)');
    expect(html).toContain('- docs');
    expect(html).toContain('you (UI)');
  });

  it('says nothing is open when the earlier handoff left nothing', () => {
    const html = renderStatic(<HandoffRelayView handoffs={[h('1', 'alice', ''), h('2', 'bob', '')]} now={NOW} />);
    expect(html).toContain('nothing left open');
    expect(html).not.toContain('aria-expanded');
  });
});

describe('HandoffRelay', () => {
  const history = (handoffs: TaskHandoff[]): TaskHandoffHistory => ({ handoffs, events: [] });

  it('renders nothing while loading and for a task with a single handoff', () => {
    expect(renderStatic(<HandoffRelay taskId="t" />)).toBe('');
    const one = renderStatic(<HandoffRelay taskId="t" />, {
      data: [[keys.taskHandoffs('t'), history([h('1', 'alice', '- a')])]],
    });
    expect(one).toBe('');
  });

  it('draws the relay from the loaded history', () => {
    const html = renderStatic(<HandoffRelay taskId="t" />, {
      data: [[keys.taskHandoffs('t'), history([h('1', 'alice', '- a'), h('2', 'bob', '')])]],
    });
    expect(html).toContain('alice');
    expect(html).toContain('bob');
    expect(html).toContain('lost 1');
  });
});
