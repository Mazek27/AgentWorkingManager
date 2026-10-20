import type { Schedule } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  canSubmitSchedule,
  describeCron,
  emptyScheduleForm,
  formatRunTime,
  previewRuns,
  scheduleFormFrom,
  toCreateScheduleInput,
  toScheduleUpdatePatch,
  upcomingRuns,
} from './schedules';

const now = new Date('2026-10-09T10:00:00.000Z'); // a Friday

const schedule: Schedule = {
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
};

describe('previewRuns', () => {
  it('lists the next 3 runs in the zone', () => {
    const { runs, error } = previewRuns('0 9 * * 1', 'Europe/Warsaw', now);
    expect(error).toBeNull();
    expect(runs.map((d) => d.toISOString())).toEqual([
      '2026-10-12T07:00:00.000Z',
      '2026-10-19T07:00:00.000Z',
      '2026-10-26T08:00:00.000Z', // after the switch to CET
    ]);
  });

  it('is empty without an error for an empty expression; reports a bad cron or zone', () => {
    expect(previewRuns('  ', 'UTC', now)).toEqual({ runs: [], error: null });
    expect(previewRuns('61 * * * *', 'UTC', now).error).toContain('minute value 61 is out of range');
    expect(previewRuns('0 0 30 2 *', 'UTC', now).error).toContain('never fires');
    expect(previewRuns('@daily', 'Mars/Base', now).error).toBe('Unknown time zone: Mars/Base');
  });
});

describe('upcomingRuns', () => {
  it('starts at the stored nextRunAt (also an overdue one) and follows the cron; none while paused', () => {
    expect(upcomingRuns(schedule).map((d) => d.toISOString())).toEqual([
      '2026-10-12T07:00:00.000Z',
      '2026-10-19T07:00:00.000Z',
      '2026-10-26T08:00:00.000Z',
    ]);
    expect(upcomingRuns({ ...schedule, nextRunAt: '2026-10-05T07:00:00.000Z' }, 1).map((d) => d.toISOString())).toEqual(
      ['2026-10-05T07:00:00.000Z'],
    );
    expect(upcomingRuns({ ...schedule, enabled: false, nextRunAt: null })).toEqual([]);
  });

  it('keeps a DST-shifted stored nextRunAt (02:30 -> 03:30 on spring-forward day) as the first run', () => {
    const dst = { ...schedule, cron: '30 2 * * *', nextRunAt: '2027-03-28T01:30:00.000Z' };
    expect(upcomingRuns(dst).map((d) => d.toISOString())).toEqual([
      '2027-03-28T01:30:00.000Z',
      '2027-03-29T00:30:00.000Z',
      '2027-03-30T00:30:00.000Z',
    ]);
  });
});

describe('formatRunTime', () => {
  it('formats the wall-clock time in the zone', () => {
    expect(formatRunTime('2026-10-12T07:00:00.000Z', 'Europe/Warsaw')).toBe('Mon 2026-10-12 09:00');
    expect(formatRunTime(new Date('2026-10-12T07:00:00.000Z'), 'UTC')).toBe('Mon 2026-10-12 07:00');
    expect(formatRunTime('2026-10-12T00:05:00.000Z', 'Nope/Zone')).toBe('Mon 2026-10-12 00:05');
  });
});

describe('schedule form mapping', () => {
  it('create input trims and omits empty optionals', () => {
    const s = { ...emptyScheduleForm('UTC'), name: ' Deps ', title: ' Update ', description: '  ' };
    expect(toCreateScheduleInput(s)).toEqual({
      name: 'Deps',
      cron: '0 9 * * 1',
      timezone: 'UTC',
      title: 'Update',
      enabled: true,
    });
    expect(
      toCreateScheduleInput({ ...s, template: 'chore', milestone: 'Q4', description: 'x', labels: ['ops'] }),
    ).toMatchObject({
      template: 'chore',
      milestone: 'Q4',
      description: 'x',
      labels: ['ops'],
    });
  });

  it('update patch has only the changed fields; cleared optionals are null', () => {
    const form = scheduleFormFrom(schedule);
    expect(toScheduleUpdatePatch(form, schedule)).toEqual({});
    expect(toScheduleUpdatePatch({ ...form, template: '', enabled: false, description: 'Bump' }, schedule)).toEqual({
      template: null,
      enabled: false,
      description: 'Bump',
    });
    // Labels: the whole set when it differs (case-insensitively, order ignored).
    const labelled = { ...schedule, labels: ['ops', 'chore'] };
    expect(toScheduleUpdatePatch({ ...scheduleFormFrom(labelled), labels: ['CHORE', 'ops'] }, labelled)).toEqual({});
    expect(toScheduleUpdatePatch({ ...scheduleFormFrom(labelled), labels: [] }, labelled)).toEqual({ labels: [] });
    expect(toScheduleUpdatePatch({ ...form, labels: ['ops'] }, schedule)).toEqual({ labels: ['ops'] });
  });

  it('describeCron names daily, weekday and single-weekday schedules, anything else stays as is', () => {
    expect(describeCron('0 8 * * *')).toBe('Daily 08:00');
    expect(describeCron('0 9 * * 1-5')).toBe('Weekdays 09:00');
    expect(describeCron('0 8 * * 1')).toBe('Every Monday 08:00');
    expect(describeCron('30 17 * * 5')).toBe('Every Friday 17:30');
    expect(describeCron('0 8 * * 0')).toBe('Every Sunday 08:00');
    expect(describeCron('0 8 * * 7')).toBe('Every Sunday 08:00');
    expect(describeCron('*/5 * * * *')).toBe('*/5 * * * *');
    expect(describeCron('@daily')).toBe('@daily');
    expect(describeCron('0 8 1 * *')).toBe('0 8 1 * *');
    expect(describeCron('0 25 * * *')).toBe('0 25 * * *');
  });

  it('can submit with name, cron, title and zone and a clean preview', () => {
    const form = scheduleFormFrom(schedule);
    expect(canSubmitSchedule(form, { runs: [], error: null })).toBe(true);
    expect(canSubmitSchedule({ ...form, title: ' ' }, { runs: [], error: null })).toBe(false);
    expect(canSubmitSchedule(form, { runs: [], error: 'bad' })).toBe(false);
  });
});
