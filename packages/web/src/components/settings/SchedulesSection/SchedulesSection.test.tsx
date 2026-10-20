import type { Schedule } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { SchedulesSection } from './SchedulesSection';

const schedule = (over: Partial<Schedule>): Schedule => ({
  id: 's1',
  projectId: 'p1',
  name: 'Deps',
  cron: '0 9 * * 1',
  timezone: 'Europe/Warsaw',
  title: 'Dependency update',
  description: null,
  templateId: 't1',
  template: 'chore',
  milestoneId: null,
  milestone: null,
  labels: [],
  consecutiveFailures: 0,
  lastError: null,
  lastFailedAt: null,
  enabled: true,
  lastRunAt: null,
  nextRunAt: '2026-10-12T07:00:00.000Z',
  lastTaskId: null,
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
  ...over,
});

describe('SchedulesSection', () => {
  it('is the #schedules card with the New schedule action and a loading state', () => {
    const html = renderStatic(<SchedulesSection projectId="p1" />);
    expect(html).toContain('<section id="schedules"');
    expect(html).toContain('>Recurring tasks</h2>');
    expect(html).toContain('>New schedule</button>');
    expect(html).toContain('Loading...');
  });

  it('shows the empty text', () => {
    expect(renderStatic(<SchedulesSection projectId="p1" />, { data: [[keys.schedules('p1'), []]] })).toContain(
      'No recurring tasks yet.',
    );
  });

  it('lists each schedule with cron, zone, its next 3 runs in the zone, Run now and the last run task link', () => {
    const html = renderStatic(<SchedulesSection projectId="p1" />, {
      data: [
        [
          keys.schedules('p1'),
          [
            schedule({ lastRunAt: '2026-10-05T07:00:00.000Z', lastTaskId: 'task1' }),
            schedule({
              id: 's2',
              name: 'Nightly',
              cron: '@daily',
              timezone: 'UTC',
              enabled: false,
              nextRunAt: null,
              template: null,
            }),
          ],
        ],
      ],
    });
    expect(html).toContain('>Deps</span>');
    expect(html).toContain('0 9 * * 1 · Europe/Warsaw');
    expect(html).toContain('aria-label="Next runs of Deps"');
    for (const run of ['Mon 2026-10-12 09:00', 'Mon 2026-10-19 09:00', 'Mon 2026-10-26 09:00'])
      expect(html).toContain(run);
    expect(html).toContain('template chore');
    expect(html).toContain('href="/projects/p1/tasks/task1"');
    expect(html.match(/>Run now<\/button>/g)).toHaveLength(2);
    expect(html).toContain('data-tip="Edit schedule"');
    // The paused one: badge, no next runs.
    expect(html).toContain('>paused</span>');
    expect(html).toContain('>enabled</span>');
    expect(html).not.toContain('aria-label="Next runs of Nightly"');
  });

  it('shows the labels, a failing schedule (backoff) and one disabled after repeated failures', () => {
    const html = renderStatic(<SchedulesSection projectId="p1" />, {
      data: [
        [
          keys.schedules('p1'),
          [
            schedule({
              labels: ['chore', 'ops'],
              consecutiveFailures: 2,
              lastError: 'boom',
              lastFailedAt: '2026-10-09T09:00:00.000Z',
            }),
            schedule({
              id: 's2',
              name: 'Nightly',
              enabled: false,
              nextRunAt: null,
              consecutiveFailures: 10,
              lastError: 'bang',
            }),
          ],
        ],
      ],
    });
    expect(html).toContain('labels chore, ops');
    expect(html).toContain('>failing ×2</span>');
    expect(html).toContain('Last 2 runs failed, retrying with a backoff: boom');
    expect(html).toContain('>disabled</span>');
    expect(html).toContain('Disabled after 10 failed runs in a row: bang');
    expect(html).not.toContain('>paused</span>');
  });
});
