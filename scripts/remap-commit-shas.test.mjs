import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createRemapper, run } from './remap-commit-shas.mjs';

const sha = (prefix) => prefix.padEnd(40, '0123456789');
const OLD = sha('aaaaaaa1');
const NEW = sha('bbbbbbb2');
const GONE = sha('ccccccc3');
const MAP = `${OLD} ${NEW}\n${GONE} ${'0'.repeat(40)}\n`;

function withDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'awm-remap-'));
  const dbPath = join(dir, 'awm.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, description TEXT, notes TEXT, summary TEXT, commits TEXT);
      CREATE TABLE subtasks (notes TEXT, commits TEXT);
      CREATE TABLE commit_meta (project_id TEXT, sha TEXT, subject TEXT, PRIMARY KEY (project_id, sha));
      CREATE TABLE note_entries (body TEXT);
      CREATE TABLE note_versions (body TEXT);
      CREATE TABLE task_documents (content TEXT);
      CREATE TABLE milestones (description TEXT);
      CREATE TABLE questions (question TEXT);
      CREATE TABLE notifications (body TEXT);
      CREATE TABLE activity (payload TEXT);
      CREATE VIRTUAL TABLE search_index USING fts5(title, content = 'tasks', content_rowid = 'rowid');`);
    fn(db, dbPath);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('keeps the stored length and only replaces whole words', () => {
  const remap = createRemapper(MAP);
  const out = (text, json) => remap(text, json).text;
  assert.equal(out(`${OLD} (aaaaaaa, aaaaaaa1).`), `${NEW} (bbbbbbb, bbbbbbb2).`);
  for (const same of ['aaaaaa', 'xaaaaaaa', 'aaaaaaaZ', 'AAAAAAA', 'aaaaaaa2', 'ccccccc', NEW]) {
    assert.equal(out(same), same);
  }
});

test('finds a SHA right after a JSON escape and keeps the JSON valid', () => {
  const remap = createRemapper(MAP);
  const value = { text: 'a\naaaaaaa\taaaaaaa1 "aaaaaaa" \\naaaaaaa' };
  const { text, tokens } = remap(JSON.stringify(value), true);
  assert.equal(tokens, 3);
  assert.deepEqual(JSON.parse(text), { text: 'a\nbbbbbbb\tbbbbbbb2 "bbbbbbb" \\naaaaaaa' });
});

test('refuses ambiguous prefixes and malformed or chained maps', () => {
  const twin = sha('aaaaaaa9');
  assert.throws(() => createRemapper(`${MAP}${twin} ${sha('ddddddd')}`)('aaaaaaa'), /ambiguous/);
  assert.throws(() => createRemapper(`${MAP}${sha('eeeeeee')} ${sha('bbbbbbb9')}`)('aaaaaaa'), /ambiguous/);
  assert.throws(() => createRemapper(`${OLD} ${NEW}\n${NEW} ${GONE}`), /both an old and a new/);
  assert.throws(() => createRemapper('nope'), /malformed/);
});

test('dry run writes nothing, apply rewrites once, a second run finds nothing', () => {
  withDb((db, dbPath) => {
    db.prepare('INSERT INTO tasks (id, title, commits) VALUES (?, ?, ?)').run(
      't',
      'plain',
      JSON.stringify([OLD, GONE]),
    );
    db.exec("INSERT INTO search_index (search_index) VALUES ('rebuild')");
    const meta = db.prepare('INSERT INTO commit_meta VALUES (?, ?, ?)');
    meta.run('p', OLD, 'old row');
    meta.run('p', NEW, 'new row');
    meta.run('q', OLD, 'moved');
    const commits = () => JSON.parse(db.prepare('SELECT commits FROM tasks').get().commits);
    const tokens = (apply) => run({ dbPath, mapText: MAP, apply }).reduce((n, r) => n + r.tokens, 0);

    assert.equal(tokens(false), 3);
    assert.deepEqual(commits(), [OLD, GONE]);
    assert.equal(tokens(true), 3);
    assert.deepEqual(commits(), [NEW, GONE]);
    assert.deepEqual(
      db
        .prepare('SELECT project_id AS p, sha, subject FROM commit_meta ORDER BY 1')
        .all()
        .map((r) => ({ ...r })),
      [
        { p: 'p', sha: NEW, subject: 'new row' },
        { p: 'q', sha: NEW, subject: 'moved' },
      ],
    );
    assert.equal(tokens(true), 0);
  });
});

test('an ambiguous prefix anywhere stops --apply before the first write', () => {
  withDb((db, dbPath) => {
    db.prepare('INSERT INTO tasks (id, title) VALUES (?, ?)').run('t', 'commit aaaaaaa1');
    db.exec("INSERT INTO note_entries VALUES ('aaaaaaa')");
    const mapText = `${MAP}${sha('aaaaaaa9')} ${sha('ddddddd')}`;
    assert.throws(() => run({ dbPath, mapText, apply: true }), /ambiguous/);
    assert.equal(db.prepare('SELECT title FROM tasks').get().title, 'commit aaaaaaa1');
  });
});

test('reports a search index that does not match', () => {
  withDb((db, dbPath) => {
    // no trigger in this schema: the index misses the row, so the integrity check fails
    db.prepare('INSERT INTO tasks (id, title) VALUES (?, ?)').run('t', 'commit aaaaaaa');
    assert.throws(() => run({ dbPath, mapText: MAP, apply: true }), /malformed|corrupt/i);
  });
});
