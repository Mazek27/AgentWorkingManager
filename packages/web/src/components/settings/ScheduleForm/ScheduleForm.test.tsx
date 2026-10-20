import type { Schedule } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { ScheduleForm } from './ScheduleForm';

const schedule: Schedule = {
  id: 's1',
  projectId: 'p1',
  name: 'New year',
  cron: '0 9 1 1 *',
  timezone: 'Europe/Warsaw',
  title: 'Yearly review',
  description: 'Look back',
  templateId: null,
  template: null,
  milestoneId: 'm1',
  milestone: 'Q4',
  labels: [],
  consecutiveFailures: 0,
  lastError: null,
  lastFailedAt: null,
  enabled: false,
  lastRunAt: null,
  nextRunAt: null,
  lastTaskId: null,
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

describe('ScheduleForm', () => {
  it('create form: default cron with its 3 previewed runs, no Delete, submit disabled until name and title are given', () => {
    const html = renderStatic(<ScheduleForm projectId="p1" schedule={null} onDone={() => {}} />);
    expect(html).toContain('id="sch-name"');
    expect(html).toContain('value="0 9 * * 1"');
    expect(html).toContain('aria-label="Next runs"');
    expect(html.match(/<time dateTime=/g)).toHaveLength(3);
    expect(html).not.toContain('>Delete<');
    const submit = /<button[^>]*type="submit"[^>]*>Create schedule<\/button>/.exec(html)?.[0];
    expect(submit).toContain('disabled=""');
  });

  it('edit form: prefilled fields, the yearly preview in the zone, Delete and an enabled Save', () => {
    const html = renderStatic(<ScheduleForm projectId="p1" schedule={schedule} onDone={() => {}} />, {
      data: [
        [keys.templates('p1'), []],
        [keys.milestones('p1'), []],
      ],
    });
    expect(html).toContain('value="New year"');
    expect(html).toContain('value="Yearly review"');
    expect(html).toContain('value="Europe/Warsaw"');
    expect(html).toContain('Look back</textarea>');
    expect(html).toContain('Next runs (Europe/Warsaw) once enabled');
    expect(html).toMatch(/-01-01 09:00</);
    expect(html).toContain('>Delete</button>');
    const submit = /<button[^>]*type="submit"[^>]*>Save<\/button>/.exec(html)?.[0];
    expect(submit).toBeDefined();
    expect(submit).not.toContain('disabled=""');
  });

  it('shows the Labels multi-select when the project has labels (or the schedule carries some)', () => {
    expect(renderStatic(<ScheduleForm projectId="p1" schedule={null} onDone={() => {}} />)).not.toContain(
      'aria-label="Schedule labels"',
    );
    const label = {
      id: 'l1',
      projectId: 'p1',
      name: 'chore',
      color: 'gray',
      taskCount: 0,
      createdAt: '',
      updatedAt: '',
    };
    const create = renderStatic(<ScheduleForm projectId="p1" schedule={null} onDone={() => {}} />, {
      data: [[keys.labels('p1'), [label]]],
    });
    expect(create).toContain('aria-label="Schedule labels"');
    expect(create).toContain('>No labels<');
    const edit = renderStatic(
      <ScheduleForm projectId="p1" schedule={{ ...schedule, labels: ['chore'] }} onDone={() => {}} />,
    );
    expect(edit).toMatch(/aria-label="Schedule labels"[^>]*>.*1 label/);
  });

  it('shows the cron problem inline and disables submit', () => {
    const html = renderStatic(
      <ScheduleForm projectId="p1" schedule={{ ...schedule, cron: '0 9 31 2 *' }} onDone={() => {}} />,
    );
    expect(html).toContain('id="sch-cron-error"');
    expect(html).toContain('never fires');
    expect(html).toContain('No runs to show.');
    const submit = /<button[^>]*type="submit"[^>]*>Save<\/button>/.exec(html)?.[0];
    expect(submit).toContain('disabled=""');
  });
});
