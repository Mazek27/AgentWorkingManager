import type { HealthDetails } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { StatusPanel } from './StatusPanel';

const base: HealthDetails = {
  status: 'ok',
  serverVersion: '1.2.3',
  protocolVersion: 37,
  startedAt: '2026-10-01T00:00:00.000Z',
  uptimeSec: 3700,
  leader: true,
  db: { sizeBytes: 5 * 1024 * 1024, walBytes: 2048, migrations: { applied: 40, latest: '0040_x', unknown: [] } },
  outbox: { mail: { pending: 2, failed: 1 }, webhooks: { pending: 0, failed: 3 } },
  embeddings: { enabled: true, model: 'bge-small', ready: true, pending: 4, embedded: 120 },
  email: { enabled: true },
  errors: { total: 0, bySource: { http: 0, unhandledRejection: 0, uncaughtException: 0 }, recent: [] },
};

const render = (h: HealthDetails) =>
  renderStatic(<StatusPanel now={Date.parse('2026-10-02T00:00:00.000Z')} />, { data: [[keys.healthDetails(), h]] });

describe('StatusPanel', () => {
  it('shows a healthy server', () => {
    const html = render(base);
    expect(html).toContain('Server status');
    expect(html).toContain('v1.2.3, protocol 37');
    expect(html).toContain('leader');
    expect(html).toContain('5 MB');
    expect(html).toContain('40 migrations (latest 0040_x)');
    expect(html).toContain('Mail 2 pending, 1 failed; webhooks 0 pending, 3 failed');
    expect(html).toContain('Ready, model bge-small, 120 embedded, 4 pending');
    expect(html).toContain('No unhandled errors since start.');
    expect(html).not.toContain('draining');
    expect(html).not.toContain('Unknown migrations');
  });

  it('lists recent errors with request id, route and a collapsible stack', () => {
    const html = render({
      ...base,
      status: 'draining',
      errors: {
        total: 2,
        bySource: { http: 1, unhandledRejection: 1, uncaughtException: 0 },
        recent: [
          {
            at: '2026-10-01T23:00:00.000Z',
            source: 'http',
            name: 'TypeError',
            message: 'boom',
            stack: 'TypeError: boom\n at x',
            requestId: 'req123',
            method: 'GET',
            path: '/api/tasks',
          },
          { at: '2026-10-01T22:00:00.000Z', source: 'unhandledRejection', name: 'Error', message: 'late' },
        ],
      },
    });
    expect(html).toContain('2 since start (http 1, unhandledRejection 1, uncaughtException 0)');
    expect(html).toContain('>http<');
    expect(html).toContain('GET /api/tasks');
    expect(html).toContain('req req123');
    expect(html).toContain('TypeError: boom');
    expect(html).toContain('<details');
    expect(html).toContain('>draining<');
    expect(html.match(/<details/g)).toHaveLength(1);
  });

  it('says why recall is not working when embeddings are off or not ready', () => {
    expect(
      render({ ...base, embeddings: { enabled: false, model: 'm', ready: false, pending: 0, embedded: 0 } }),
    ).toContain('recall uses text search only');
    expect(
      render({ ...base, embeddings: { enabled: true, model: 'm', ready: false, pending: 9, embedded: 0 } }),
    ).toContain('Not ready, model m, 0 embedded, 9 pending');
    expect(render({ ...base, embeddings: null })).toContain('Not available');
  });

  it('warns about migrations this build does not know', () => {
    const html = render({
      ...base,
      db: { ...base.db, migrations: { applied: 42, latest: '0042_y', unknown: ['0041_z', '0042_y'] } },
    });
    expect(html).toContain('Unknown migrations');
    expect(html).toContain('0041_z, 0042_y');
  });

  describe('backups', () => {
    const backup = {
      enabled: true,
      cron: '0 3 * * *',
      timeZone: 'Europe/Warsaw',
      keep: 7,
      maxAgeDays: 30,
      dir: '/data/backups',
      nextRunAt: '2026-10-03T01:00:00.000Z',
      last: null,
    };

    it('renders no backup rows without the backup key', () => {
      const html = render(base);
      expect(html).not.toContain('Backups');
      expect(html).not.toContain('Last backup');
    });

    it('says when scheduled backups are off', () => {
      const html = render({ ...base, backup: { ...backup, enabled: false } });
      expect(html).toContain('Off: no scheduled backups');
      expect(html).not.toContain('0 3 * * *');
    });

    it('shows schedule, retention and an ok last run with size and copy', () => {
      const html = render({
        ...base,
        backup: {
          ...backup,
          last: {
            lastRunAt: '2026-10-01T23:00:00.000Z',
            ok: true,
            file: 'awm-backup-1.db',
            bytes: 2 * 1024 * 1024,
            durationMs: 900,
            pruned: [],
            copy: { ok: true, target: '/mnt/nas' },
          },
        },
      });
      expect(html).toContain('0 3 * * *');
      expect(html).toContain('Europe/Warsaw');
      expect(html).toContain('keep 7, max age 30 days');
      expect(html).toContain('>ok<');
      expect(html).toContain('awm-backup-1.db, 2 MB');
      expect(html).toContain('copied to /mnt/nas');
    });

    it('shows the failed stage and error of a failed run', () => {
      const html = render({
        ...base,
        backup: {
          ...backup,
          last: {
            lastRunAt: '2026-10-01T23:00:00.000Z',
            ok: false,
            stage: 'copy',
            file: 'awm-backup-1.db',
            bytes: 10,
            durationMs: 5,
            error: 'disk full',
            pruned: [],
            copy: { ok: false, error: 'nas offline' },
          },
        },
      });
      expect(html).toContain('>failed<');
      expect(html).toContain('copy stage');
      expect(html).toContain('disk full');
      expect(html).toContain('copy failed');
      expect(html).toContain('Copy: nas offline');
    });
  });

  it('shows nothing but the heading before the data arrives', () => {
    const html = renderStatic(<StatusPanel now={0} />);
    expect(html).toContain('Server status');
    expect(html).not.toContain('protocol');
  });
});
