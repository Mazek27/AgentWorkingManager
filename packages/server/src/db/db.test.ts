import { describe, expect, it, vi } from 'vitest';
import { openDb } from './index.js';
import { runMigrations } from './migrate.js';
import { EventBus } from '../events.js';

describe('openDb / migrations', () => {
  it('creates all tables, enables foreign keys and is idempotent', () => {
    const { sqlite } = openDb(':memory:');
    const tables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .pluck()
      .all();
    expect(tables).toEqual(expect.arrayContaining(['_migrations', 'activity', 'agents', 'projects', 'subtasks', 'tasks']));
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(runMigrations(sqlite)).toEqual([]);
  });
});

describe('EventBus', () => {
  it('fans out synchronously, isolates listener errors and unsubscribes', () => {
    const bus = new EventBus();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen: string[] = [];
    bus.subscribe(() => {
      throw new Error('boom');
    });
    const off = bus.subscribe((e) => seen.push(e.type));
    bus.emit({ type: 'project.changed', projectId: 'p1' });
    off();
    bus.emit({ type: 'project.changed', projectId: 'p1' });
    expect(seen).toEqual(['project.changed']);
    expect(errSpy).toHaveBeenCalledTimes(2);
    errSpy.mockRestore();
  });
});
