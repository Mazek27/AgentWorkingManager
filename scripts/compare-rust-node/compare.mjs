#!/usr/bin/env node
// Deep diff of node.json and rust.json (scripts/compare-rust-node/README.md). Numbers compare by value; a number that is
// equal but printed differently (`3` vs `3.0`) is reported separately as a text difference.
//
//   node scripts/compare-rust-node/compare.mjs [dir=target/compare] [max lines=200]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2] ?? 'target/compare';
const max = Number(process.argv[3] ?? 200);
// Keeps each number's source text (JSON.parse source access, Node 21+).
const load = (f) =>
  JSON.parse(readFileSync(join(dir, f), 'utf8'), (_k, v, ctx) =>
    typeof v === 'number' ? { num: v, raw: ctx.source } : v,
  );
const node = load('node.json');
const rust = load('rust.json');

const diffs = [];
const textDiffs = [];
const isNum = (v) => v !== null && typeof v === 'object' && 'num' in v && 'raw' in v;
const show = (v) => (isNum(v) ? v.raw : JSON.stringify(v, (_k, x) => (isNum(x) ? x.num : x))?.slice(0, 200));

function walk(a, b, path) {
  if (isNum(a) && isNum(b)) {
    if (a.num !== b.num) diffs.push(`${path}: node ${a.raw} rust ${b.raw}`);
    else if (a.raw !== b.raw) textDiffs.push(`${path}: node ${a.raw} rust ${b.raw}`);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) diffs.push(`${path}: length node ${a.length} rust ${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) walk(a[i], b[i], `${path}[${i}]`);
    return;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object' && !isNum(a) && !isNum(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      // An absent optional field and null mean the same to a client only when the schema says so: report both.
      if (!(k in b)) diffs.push(`${path}.${k}: only in node (${show(a[k])})`);
      else if (!(k in a)) diffs.push(`${path}.${k}: only in rust (${show(b[k])})`);
      else walk(a[k], b[k], `${path}.${k}`);
    }
    return;
  }
  if (a !== b) diffs.push(`${path}: node ${show(a)} rust ${show(b)}`);
}

for (const k of ['overview', 'summary', 'agentCosts', 'metrics', 'timeline', 'trace', 'actual'])
  walk(node[k], rust[k], k);

const head = (list) => list.slice(0, max).join('\n');
console.log(`value differences: ${diffs.length}\n${head(diffs)}`);
console.log(`\nprinted-text differences (equal numbers): ${textDiffs.length}\n${head(textDiffs)}`);
process.exit(diffs.length > 0 ? 1 : 0);
