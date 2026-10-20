import type { Activity } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ActivityTimeline } from './ActivityTimeline';

const at = new Date(Date.now() - 5 * 60_000).toISOString();
const entry = (extra: Partial<Activity> = {}): Activity => ({
  id: 'a1',
  projectId: 'p1',
  taskId: 't1',
  subtaskId: null,
  agentId: 'g1',
  agentName: 'main',
  userId: null,
  userName: null,
  type: 'task.claimed',
  payload: {},
  createdAt: at,
  ...extra,
});

describe('ActivityTimeline', () => {
  it('shows "No activity yet." for an empty feed', () => {
    expect(renderStatic(<ActivityTimeline activity={[]} />)).toContain('No activity yet.');
  });

  it('renders the actor, the relative time with the absolute time as tooltip, and the task link with linkTasks', () => {
    const html = renderStatic(
      <ActivityTimeline activity={[entry()]} linkTasks taskTitles={new Map([['t1', { title: 'Fix the board' }]])} />,
    );
    expect(html).toContain('<strong class="font-semibold">main</strong>');
    expect(html).toContain(`dateTime="${at}"`);
    expect(html).toContain('5m ago');
    expect(html).toContain(`data-tip="${new Date(at).toLocaleString()}"`);
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('Fix the board');
    // Without linkTasks no task link; unknown ids fall back to #id.
    expect(renderStatic(<ActivityTimeline activity={[entry()]} />)).not.toContain('href=');
    expect(renderStatic(<ActivityTimeline activity={[entry()]} linkTasks />)).toContain('#t1');
  });

  it('flags an outdated protocol on registration with an amber badge', () => {
    const html = renderStatic(
      <ActivityTimeline
        activity={[
          entry({
            type: 'agent.registered',
            taskId: null,
            payload: { protocolStatus: 'outdated', clientProtocol: 11 },
          }),
        ]}
      />,
    );
    expect(html).toContain('outdated instructions (protocol 11)');
    expect(html).toContain('bg-amber-chip');
  });

  it('compact: one truncated flex row per entry with the short time', () => {
    const html = renderStatic(<ActivityTimeline compact activity={[entry()]} />);
    expect(html).toContain('<ol class="flex flex-col">');
    expect(html).toContain('line-clamp-2 min-w-0 flex-1 break-words');
    expect(html).toContain('<strong class="font-medium">main</strong>');
    expect(html).toContain('>5m<');
    expect(html).not.toContain('5m ago');
    expect(html).toMatch(/data-tip="main [^"]+"/);
  });

  it('renders dense rows (12px / 17px, 6px dot) only with dense', () => {
    const dense = renderStatic(<ActivityTimeline activity={[entry()]} dense />);
    expect(dense).toContain('text-[12px] leading-[17px]');
    expect(dense).toContain('size-1.5');
    expect(dense).not.toContain('size-2 ');
    const regular = renderStatic(<ActivityTimeline activity={[entry()]} />);
    expect(regular).toContain('flex gap-2.5 text-sm');
    expect(regular).not.toContain('leading-[17px]');
  });
});
