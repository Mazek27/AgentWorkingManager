import { type BackupLastRun, HINTED_ACTIVITY_TYPES, notificationFromActivity, type ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backupActivity } from './backup-scheduler.js';
import { openDb } from './db/index.js';
import { EventBus } from './events.js';
import { createServices, type Services } from './services/index.js';

let svc: Services;
let opened: ReturnType<typeof openDb>;
let bus: EventBus;
beforeEach(() => {
  opened = openDb(':memory:');
  bus = new EventBus();
  svc = createServices(opened.db, bus, {});
});
afterEach(() => opened.sqlite.close());

const run = (over: Partial<BackupLastRun>): BackupLastRun => ({
  lastRunAt: '2026-10-20T03:00:00.000Z',
  ok: true,
  file: 'awm-20261020-030000.db',
  bytes: 2048,
  durationMs: 12,
  pruned: ['a.db', 'b.db'],
  ...over,
});

describe('backupActivity', () => {
  it('maps a successful run, with copy target and retention error', () => {
    expect(backupActivity(run({}))).toEqual({
      type: 'backup.completed',
      payload: { file: 'awm-20261020-030000.db', bytes: 2048, durationMs: 12, pruned: 2 },
    });
    const r = backupActivity(run({ stage: 'retention', error: 'EPERM', copy: { ok: true, target: '/mnt/nas' } }));
    expect(r.payload).toMatchObject({ copied: '/mnt/nas', retentionError: 'EPERM' });
  });

  it('maps failures, cutting long text', () => {
    const f = backupActivity(
      run({
        ok: false,
        stage: 'copy',
        error: 'x'.repeat(900),
        copy: { ok: false, target: 't'.repeat(300), error: 'e' },
      }),
    );
    expect(f.type).toBe('backup.failed');
    expect(f.payload).toMatchObject({ stage: 'copy', file: 'awm-20261020-030000.db' });
    expect((f.payload.error as string).length).toBe(500);
    expect((f.payload.copyTarget as string).length).toBe(200);
    expect(backupActivity(run({ ok: false, stage: 'backup', file: '', error: 'disk full' })).payload).toEqual({
      stage: 'backup',
      error: 'disk full',
    });
  });
});

describe('recordInAllProjects', () => {
  it('writes one system row per project in one go and emits per project after commit', () => {
    const a = svc.agents.register({ name: 'bot', project: 'one' }).project;
    const b = svc.agents.register({ name: 'bot2', project: 'two' }).project;
    const events: ServerEvent[] = [];
    bus.subscribe((e) => events.push(e));
    const { type, payload } = backupActivity(run({}));
    expect(svc.activity.recordInAllProjects(type, payload)).toBe(2);
    for (const p of [a, b]) {
      const rows = svc.activity.listForProject(p.id, 50).filter((r) => r.type === 'backup.completed');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ taskId: null, agentId: null, payload });
    }
    const added = events.filter((e) => e.type === 'activity.added');
    expect(added.map((e) => e.projectId).sort()).toEqual([a.id, b.id].sort());
  });

  it('is not hinted and raises no notification', () => {
    expect(HINTED_ACTIVITY_TYPES as readonly string[]).not.toContain('backup.completed');
    for (const t of ['backup.completed', 'backup.failed'] as const) {
      const row = {
        id: 'x',
        type: t,
        projectId: 'p',
        taskId: null,
        subtaskId: null,
        agentName: null,
        userName: null,
        payload: {},
      };
      expect(notificationFromActivity(row)).toBeNull();
    }
  });
});
