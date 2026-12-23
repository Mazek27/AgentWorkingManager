import type { FlakyTest, TaskCheck } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { ChecksSection, checkDuration } from './ChecksSection';

const check = (extra: Partial<TaskCheck> = {}): TaskCheck => ({
  id: 'c1',
  taskId: 't1',
  subtaskId: null,
  agentId: null,
  kind: 'test',
  status: 'passed',
  command: 'pnpm exec vitest run',
  durationMs: 12_300,
  total: 42,
  failures: [],
  retriedPass: [],
  createdAt: '2026-10-13T00:00:00.000Z',
  ...extra,
});

const task = (checks?: TaskCheck[]) => ({
  id: 't1',
  projectId: 'p1',
  subtasks: [{ id: 's1', title: 'Write the thing' }] as never,
  checks,
});

describe('ChecksSection', () => {
  it('renders nothing without checks', () => {
    expect(renderStatic(<ChecksSection task={task()} />)).toBe('');
    expect(renderStatic(<ChecksSection task={task([])} />)).toBe('');
  });

  it('shows a passed row with kind, command, duration, total and subtask title', () => {
    const html = renderStatic(<ChecksSection task={task([check({ subtaskId: 's1' })])} />);
    expect(html).toContain('>Checks</h2>');
    for (const t of ['test', 'passed', 'pnpm exec vitest run', '12.3 s', '42 total', 'Write the thing']) {
      expect(html).toContain(t);
    }
    expect(html).not.toContain('<details');
  });

  it('lists failures with message and retried passes as flaky', () => {
    const html = renderStatic(
      <ChecksSection
        task={task([
          check({
            status: 'failed',
            failures: [{ file: 'a.test.ts', name: 'breaks', message: 'expected 1\nreceived 2' }],
            retriedPass: [{ file: 'b.test.ts', name: 'wobbles' }],
          }),
        ])}
      />,
    );
    expect(html).toContain('failed');
    expect(html).toContain('a.test.ts › breaks');
    expect(html).toContain('expected 1');
    expect(html).toContain('Passed on retry');
    expect(html).toContain('b.test.ts › wobbles');
    expect(html).toContain('flaky ×1');
  });

  it('keeps long commands, step titles and failure names inside the row', () => {
    const html = renderStatic(
      <ChecksSection
        task={task([
          check({
            subtaskId: 's1',
            status: 'failed',
            failures: [{ file: 'a.test.ts', name: 'breaks', message: 'boom' }],
            retriedPass: [{ file: 'b.test.ts', name: 'wobbles' }],
          }),
        ])}
      />,
    );
    expect(html).toContain('inline-flex min-w-0 max-w-full');
    expect(html).toContain('max-w-full truncate text-xs text-muted');
    expect(html).toContain('wrap-anywhere font-mono text-red-text');
    expect(html).toContain('wrap-anywhere font-mono text-xs');
  });

  it('draws its own chevron beside the row instead of the list marker', () => {
    const html = renderStatic(
      <ChecksSection task={task([check({ retriedPass: [{ file: 'b.test.ts', name: 'wobbles' }] })])} />,
    );
    const summary = html.slice(html.indexOf('<summary'), html.indexOf('</summary>'));
    expect(summary).toContain('flex cursor-pointer list-none items-start');
    expect(summary).toContain('focus-visible:ring-2');
    expect(summary).toContain('<svg');
  });

  it('shows the project flaky tests this task touched when a check has retried passes', () => {
    const flaky: FlakyTest = {
      id: 'f1',
      projectId: 'p1',
      file: 'b.test.ts',
      name: 'wobbles',
      count: 3,
      firstSeen: '2026-10-01T00:00:00.000Z',
      lastSeen: '2026-10-02T00:00:00.000Z',
      taskIds: ['t1'],
    };
    const html = renderStatic(
      <ChecksSection task={task([check({ retriedPass: [{ file: 'b.test.ts', name: 'wobbles' }] })])} />,
      { data: [[keys.flakyTests('p1'), [flaky]]] },
    );
    expect(html).toContain('flaky ×3');
    expect(html).toContain('Flaky tests of this task');
  });
});

describe('checkDuration', () => {
  it('formats ms, seconds and minutes', () => {
    expect(checkDuration(850)).toBe('850 ms');
    expect(checkDuration(12_300)).toBe('12.3 s');
    expect(checkDuration(125_000)).toBe('2m 05s');
  });
});
