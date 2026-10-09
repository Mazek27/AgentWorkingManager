import type { MilestoneForecast } from '@awm/shared';

/** A 3-day forecast (4 tasks, 3 done, 1 open) due 2026-10-11 with ETA 2026-10-04; override fields per test. */
export const forecastFixture = (over: Partial<MilestoneForecast> = {}): MilestoneForecast => ({
  milestoneId: 'm1',
  name: 'v1',
  dueDate: '2026-10-11',
  points: [
    { date: '2026-10-01', total: 4, open: 4, done: 0 },
    { date: '2026-10-02', total: 4, open: 3, done: 1 },
    { date: '2026-10-03', total: 4, open: 1, done: 3 },
  ],
  ideal: [
    { date: '2026-10-01', open: 4 },
    { date: '2026-10-11', open: 0 },
  ],
  velocityPerDay: 1,
  open: 1,
  etaDate: '2026-10-04',
  risk: 'ok',
  uncertain: false,
  generatedAt: '2026-10-03T12:00:00.000Z',
  ...over,
});
