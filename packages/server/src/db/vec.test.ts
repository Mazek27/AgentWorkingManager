import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetLogger } from '../log.js';
import { restoreEmbeddingTables } from '../testing/embeddings-schema.js';
import { captureLogs } from '../testing/log-capture.js';

afterEach(() => resetLogger());

import { openDb } from './index.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migrations.js';
import {
  DEFAULT_EMBED_DIMS,
  embedDims,
  embedDisabled,
  ensureVecTable,
  loadVec,
  resetVecWarning,
  searchVecDims,
  vecAvailable,
  vecDims,
  vecLoaded,
} from './vec.js';

const vec = (v: number[]) => Buffer.from(new Float32Array(v).buffer);

function migrated(): Database.Database {
  const sqlite = new Database(':memory:');
  runMigrations(sqlite);
  return sqlite;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetVecWarning();
});

describe('loadVec', () => {
  it('loads sqlite-vec into the connection (idempotent)', () => {
    const sqlite = migrated();
    expect(vecLoaded(sqlite)).toBe(false);
    expect(loadVec(sqlite, { AWM_EMBED: 'on' })).toBe(true);
    expect(loadVec(sqlite, { AWM_EMBED: 'on' })).toBe(true);
    expect(vecLoaded(sqlite)).toBe(true);
    expect(sqlite.prepare('SELECT vec_version()').pluck().get()).toMatch(/^v0\./);
    sqlite.close();
  });

  it('AWM_EMBED=off does not load it', () => {
    for (const off of ['off', 'OFF', '0', 'false']) {
      const sqlite = migrated();
      expect(loadVec(sqlite, { AWM_EMBED: off })).toBe(false);
      expect(vecLoaded(sqlite)).toBe(false);
      expect(() => sqlite.prepare('SELECT vec_version()').get()).toThrow(/no such function/);
      expect(ensureVecTable(sqlite)).toBe(false);
      expect(vecAvailable(sqlite)).toBe(false);
      sqlite.close();
    }
  });

  it('returns false and warns once, without throwing, when loading fails', () => {
    const logs = captureLogs();
    const broken = {
      loadExtension: () => {
        throw new Error('cannot open shared object');
      },
    } as unknown as Database.Database;
    expect(loadVec(broken, { AWM_EMBED: 'on' })).toBe(false);
    expect(loadVec(broken, { AWM_EMBED: 'on' })).toBe(false);
    const warns = logs.records.filter((r) => r.level === 'warn');
    expect(warns).toHaveLength(1);
    expect(warns[0]!.subsystem).toBe('embeddings');
    expect(warns[0]!.msg).toMatch(/sqlite-vec not loaded.*cannot open shared object/);
    expect(vecAvailable(broken)).toBe(false);
  });
});

describe('ensureVecTable', () => {
  it('creates search_vec (text doc_id, cosine) usable for KNN', () => {
    const sqlite = migrated();
    loadVec(sqlite, { AWM_EMBED: 'on' });
    expect(ensureVecTable(sqlite, 3)).toBe(true);
    expect(ensureVecTable(sqlite, 3)).toBe(true);
    expect(vecAvailable(sqlite)).toBe(true);
    expect(vecDims(sqlite)).toBe(3);
    expect(searchVecDims(sqlite)).toBe(3);

    const ins = sqlite.prepare('INSERT INTO search_vec (doc_id, embedding) VALUES (?, ?)');
    ins.run('task:a', vec([1, 0, 0]));
    ins.run('task:b', vec([0, 1, 0]));
    ins.run('note:c', vec([2, 0.2, 0]));
    const hits = sqlite
      .prepare('SELECT doc_id, distance FROM search_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance')
      .all(vec([1, 0, 0]), 2) as { doc_id: string; distance: number }[];
    expect(hits.map((h) => h.doc_id)).toEqual(['task:a', 'note:c']);
    expect(hits[0]!.distance).toBeCloseTo(0);
    sqlite.close();
  });

  it('a different dimension drops and recreates search_vec and clears search_embeddings', () => {
    const sqlite = migrated();
    restoreEmbeddingTables(sqlite);
    loadVec(sqlite, { AWM_EMBED: 'on' });
    ensureVecTable(sqlite, 3);
    sqlite.prepare('INSERT INTO search_vec (doc_id, embedding) VALUES (?, ?)').run('task:a', vec([1, 0, 0]));
    sqlite
      .prepare('INSERT INTO search_embeddings (doc_id, model, content_hash, embedded_at) VALUES (?, ?, ?, ?)')
      .run('task:a', 'm', 'h', '2026-01-01T00:00:00.000Z');

    // recreate: false (openDb) keeps the existing table and reports its real dimension.
    expect(ensureVecTable(sqlite, 4, { recreate: false })).toBe(true);
    expect(vecDims(sqlite)).toBe(3);
    expect(sqlite.prepare('SELECT COUNT(*) FROM search_vec').pluck().get()).toBe(1);

    expect(ensureVecTable(sqlite, 4)).toBe(true);
    expect(vecDims(sqlite)).toBe(4);
    expect(searchVecDims(sqlite)).toBe(4);
    expect(sqlite.prepare('SELECT COUNT(*) FROM search_vec').pluck().get()).toBe(0);
    expect(sqlite.prepare('SELECT COUNT(*) FROM search_embeddings').pluck().get()).toBe(0);
    sqlite.prepare('INSERT INTO search_vec (doc_id, embedding) VALUES (?, ?)').run('task:a', vec([1, 0, 0, 0]));
    expect(() =>
      sqlite.prepare('INSERT INTO search_vec (doc_id, embedding) VALUES (?, ?)').run('task:b', vec([1, 0, 0])),
    ).toThrow(/dimension/i);
    sqlite.close();
  });

  it('rejects an invalid dimension', () => {
    const sqlite = migrated();
    loadVec(sqlite, { AWM_EMBED: 'on' });
    expect(() => ensureVecTable(sqlite, 0)).toThrow(/Invalid embedding dimension/);
    sqlite.close();
  });
});

describe('openDb with sqlite-vec', () => {
  it('loads the extension and creates search_vec with the configured dimension', () => {
    const { sqlite } = openDb(':memory:');
    expect(vecAvailable(sqlite)).toBe(true);
    expect(vecDims(sqlite)).toBe(embedDims());
    sqlite.close();
  });

  it('embedDims reads AWM_EMBED_DIMS, defaulting to 1024', () => {
    expect(DEFAULT_EMBED_DIMS).toBe(1024);
    expect(embedDims({})).toBe(1024);
    expect(embedDims({ AWM_EMBED_DIMS: ' 768 ' })).toBe(768);
    expect(embedDims({ AWM_EMBED_DIMS: 'x' })).toBe(1024);
    expect(embedDims({ AWM_EMBED_DIMS: '-3' })).toBe(1024);
  });

  it('a DB holding search_vec stays usable by a connection without the extension', () => {
    const dir = mkdtempSync(join(tmpdir(), 'awm-vec-'));
    const file = join(dir, 'awm.db');
    const a = openDb(file);
    a.sqlite
      .prepare('INSERT INTO search_vec (doc_id, embedding) VALUES (?, ?)')
      .run('task:a', vec(new Array(embedDims()).fill(0.5)));
    a.sqlite.close();
    try {
      const b = new Database(file);
      runMigrations(b);
      expect(vecLoaded(b)).toBe(false);
      expect((b.pragma('integrity_check') as { integrity_check: string }[])[0]!.integrity_check).toBe('ok');
      expect(() => b.exec('VACUUM')).not.toThrow();
      b.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run('p', 'x', 't', 't');
      expect(() => b.prepare('SELECT COUNT(*) FROM search_vec').get()).toThrow(/no such module: vec0/);
      b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('migration 0091_drop_search_vec', () => {
  const dropId = '0091_drop_search_vec';
  const names = (s: Database.Database) =>
    s
      .prepare(
        "SELECT name FROM sqlite_master WHERE name LIKE 'search_vec%' OR name LIKE 'search_embeddings%' OR name = 'search_docs_embeddings_ad'",
      )
      .pluck()
      .all();

  it('drops search_vec with its shadow tables, search_embeddings and the trigger, on a connection without sqlite-vec', () => {
    const dir = mkdtempSync(join(tmpdir(), 'awm-drop-vec-'));
    const path = join(dir, 'a.db');
    try {
      const first = new Database(path);
      runMigrations(
        first,
        MIGRATIONS.filter((m) => m.id !== dropId),
      );
      expect(loadVec(first, { AWM_EMBED: 'on' })).toBe(true);
      expect(ensureVecTable(first, 4)).toBe(true);
      first.prepare('INSERT INTO search_vec (doc_id, embedding) VALUES (?, ?)').run('task:t1', vec([1, 0, 0, 0]));
      expect(names(first).length).toBeGreaterThan(3);
      first.close();

      const second = new Database(path); // no extension loaded: a server with embeddings off
      expect(runMigrations(second)).toEqual([dropId]);
      expect(names(second)).toEqual([]);
      expect(vecLoaded(second)).toBe(false);
      expect(second.pragma('integrity_check', { simple: true })).toBe('ok');
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is a no-op on a database that never had the tables', () => {
    const sqlite = new Database(':memory:');
    expect(runMigrations(sqlite).at(-1)).toBe(dropId);
    expect(names(sqlite)).toEqual([]);
    sqlite.close();
  });
});
