#!/usr/bin/env node
// One-off (task VcTqKFuJPDkr): rewrites the commit SHAs stored on the board to the git history rewritten on 2026-12-11.
// Dry run by default: prints rows and tokens per table.column (never row contents), changes nothing.
//
//   node scripts/remap-commit-shas.mjs --db <awm.db> --map <commit-map.txt> [--apply]
//
// The map has one `<old40> <new40>` per line; a new SHA of all zeros = deleted commit, its references stay as they are.
// Full SHAs and unique 7+ character prefixes are replaced, keeping the stored length. --apply writes everything in one
// transaction, then verifies: a second scan finds nothing left and the FTS integrity check passes. A second run changes
// nothing. Any ambiguous prefix stops it before the first write. updated_at and the activity log are left alone; the search index
// follows through the triggers. Exit: 0 ok, 1 refused, failed or not verified (the message says when it was written).
//
// The live board (on the board host, from the repo root; the server keeps running). node:22-alpine has node:sqlite with
// FTS5; the uid is the server's, so no root-owned -wal / -shm file is left. Both containers run on one kernel and one
// local filesystem, so SQLite's locks and the WAL shared memory work across them. Never run it on a copied-out file.
//
//   docker exec agentworkingmanager-awm-blue-1 awm backup --out /data/backups/awm-pre-sha-remap.db.gz   # active colour
//   remap() { docker run --rm --network none --user 1000:999 -v agentworkingmanager_awm-data:/data \
//     -v "$PWD/scripts/remap-commit-shas.mjs:/remap.mjs:ro" \
//     -v "$HOME/.awm/awm-rewrite-commit-map-2026-12-11.txt:/map.txt:ro" \
//     node:22-alpine node --no-warnings /remap.mjs --db /data/awm.db --map /map.txt "$@"; }
//   remap; remap --apply; remap      # the last one must report 0 tokens

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const COLUMNS = [
  ['tasks', 'title'],
  ['tasks', 'description'],
  ['tasks', 'notes'],
  ['tasks', 'summary', 'json'],
  ['tasks', 'commits', 'json'],
  ['subtasks', 'notes'],
  ['subtasks', 'commits', 'json'],
  ['commit_meta', 'sha'],
  ['note_entries', 'body'],
  ['note_versions', 'body'],
  ['task_documents', 'content'],
  ['milestones', 'description'],
  ['questions', 'question'],
  ['notifications', 'body'],
  ['activity', 'payload', 'json'],
];

const WORD = /[0-9A-Za-z]+/g;
// In raw JSON an escape such as \n is consumed first, else its letter would glue to the SHA after it.
const JSON_WORD = /\\u[0-9a-fA-F]{4}|\\.|[0-9A-Za-z]+/g;
const SHA = /^[0-9a-f]{7,40}$/;

/** Returns `(text, isJson) => { text, tokens }`; throws on a malformed map and, when used, on an ambiguous prefix. */
export function createRemapper(mapText) {
  const target = new Map(); // every known SHA -> its new SHA, or null when it is to be left alone
  const pairs = mapText.trim().split('\n');
  for (const line of pairs) {
    const m = /^([0-9a-f]{40}) ([0-9a-f]{40})$/.exec(line.trim());
    if (!m) throw new Error('malformed line in the commit map');
    target.set(m[1], /^0+$/.test(m[2]) ? null : m[2]);
  }
  for (const next of [...target.values()]) {
    if (next === null) continue;
    if (target.has(next)) throw new Error(`${next} is both an old and a new SHA`);
    target.set(next, null);
  }
  const byPrefix = Map.groupBy(target.keys(), (sha) => sha.slice(0, 7));
  const find = (token) => {
    const hits = (byPrefix.get(token.slice(0, 7)) ?? []).filter((sha) => sha.startsWith(token));
    if (hits.length > 1) throw new Error(`ambiguous SHA prefix ${token}`);
    return hits[0];
  };
  return (text, isJson) => {
    let tokens = 0;
    const out = text.replace(isJson ? JSON_WORD : WORD, (word) => {
      if (!SHA.test(word)) return word;
      const next = target.get(find(word));
      if (!next) return word;
      const short = next.slice(0, word.length);
      find(short); // the new prefix must be unique too, else a second run could change it again
      tokens++;
      return short;
    });
    return { text: out, tokens };
  };
}

/** Finds what has to change, per column. Reads only. */
function scan(db, remap) {
  return COLUMNS.map(([table, column, json]) => {
    const changes = [];
    let tokens = 0;
    for (const { id, value } of db
      .prepare(`SELECT rowid AS id, "${column}" AS value FROM "${table}" WHERE typeof("${column}") = 'text'`)
      .iterate()) {
      const result = remap(value, json === 'json');
      if (result.tokens === 0) continue;
      tokens += result.tokens;
      changes.push({ id, before: value, after: result.text });
    }
    return { table, column, changes, tokens };
  });
}

/** Writes the changes of a scan; a row the server changed after the scan is skipped (the verification reports it). */
function write(db, report) {
  for (const { table, column, changes } of report) {
    // commit_meta is a cache keyed by the SHA: when the new SHA already has a row, that one stays.
    const cache = table === 'commit_meta';
    const where = `WHERE rowid = ? AND "${column}" = ?`;
    const update = db.prepare(`UPDATE ${cache ? 'OR IGNORE ' : ''}"${table}" SET "${column}" = ? ${where}`);
    for (const { id, before, after } of changes) {
      update.run(after, id, before);
      if (cache) db.prepare(`DELETE FROM commit_meta ${where}`).run(id, before);
    }
  }
}

const total = (report) => report.reduce((sum, r) => sum + r.tokens, 0);

export function run({ dbPath, mapText, apply = false }) {
  const remap = createRemapper(mapText);
  const db = new DatabaseSync(dbPath, { readOnly: !apply });
  try {
    db.exec('PRAGMA busy_timeout = 30000');
    // The scans run outside the write transaction: the server gives up on a locked database after 5 s.
    const report = scan(db, remap);
    if (!apply) return report;
    // An error before COMMIT closes the connection with the transaction open, which rolls it back.
    db.exec('BEGIN IMMEDIATE');
    const start = Date.now();
    write(db, report);
    db.exec('COMMIT');
    const lockMs = Date.now() - start;
    const left = total(scan(db, remap));
    if (left > 0) throw new Error(`written, but the server stored ${left} more old SHAs meanwhile: run --apply again`);
    db.exec("INSERT INTO search_index (search_index, rank) VALUES ('integrity-check', 1)");
    console.log(`write lock held ${lockMs} ms`);
    return report;
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({
      options: { db: { type: 'string' }, map: { type: 'string' }, apply: { type: 'boolean', default: false } },
    });
    if (!values.db || !values.map) throw new Error('usage: --db <awm.db> --map <commit-map.txt> [--apply]');
    const start = Date.now();
    const report = run({ dbPath: values.db, mapText: readFileSync(values.map, 'utf8'), apply: values.apply });
    for (const r of report)
      console.log(`${`${r.table}.${r.column}`.padEnd(24)} rows ${r.changes.length}  tokens ${r.tokens}`);
    console.log(
      `${values.apply ? 'APPLIED and verified' : 'dry run'}: ${total(report)} tokens, ${Date.now() - start} ms`,
    );
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  }
}
