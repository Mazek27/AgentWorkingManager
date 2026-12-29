// What the Node originals of the client's code answered, recorded once (before they were deleted) into
// test/golden/<test file>.json. Not re-recorded to make the client pass: a deliberate difference is asserted in the
// test, a deliberate change of a text is edited in the file by hand.
// `golden()` gives the next recorded answer of the running test. `vars` names what differs from run to run
// (`{'<tmp>': dir}`): a placeholder in the file, the value of this run in the answer. The plugin's folder and version are two.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterAll, beforeEach, expect } from 'vitest';

const VERSION = JSON.parse(readFileSync(join(import.meta.dirname, '../../.claude-plugin/plugin.json'), 'utf8')).version;
const PLUGIN = join(import.meta.dirname, '../..');
const RECORD = !!process.env.AWM_RECORD;
// Not `(.)\1{99,}`: a backreference overflows the stack on megabytes.
const RUNS = new RegExp(
  [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 '].map((c) => `${c}{100,30000}`).join('|'),
  'g',
);

let file;
let answers;
const counts = new Map();

function load() {
  file ??= join(import.meta.dirname, '../golden', `${basename(expect.getState().testPath, '.test.mjs')}.json`);
  answers ??= RECORD ? {} : JSON.parse(readFileSync(file, 'utf8'));
}

beforeEach(() => counts.delete(expect.getState().currentTestName));
afterAll(() => {
  if (!RECORD || !answers) return;
  mkdirSync(join(file, '..'), { recursive: true });
  const lines = Object.entries(answers).map(([k, v]) => `${JSON.stringify(k)}: ${v}`);
  writeFileSync(file, `{\n${lines.join(',\n')}\n}\n`);
});

export function golden(vars = {}, run = undefined) {
  load();
  const test = expect.getState().currentTestName ?? '';
  const n = counts.get(test) ?? 0;
  counts.set(test, n + 1);
  const key = `${test} #${n}`;
  // Longest first: a directory inside another one keeps its own name.
  const pairs = Object.entries({ ...vars, '<plugin>': PLUGIN, '<plugin-version>': VERSION })
    .filter(([, real]) => real)
    .map(([name, real]) => [`@@${name}@@`, real]) // `<url>` alone is also in usage texts
    .sort((a, b) => b[1].length - a[1].length);
  const inner = (text) => JSON.stringify(text).slice(1, -1);
  if (RECORD) {
    return (async () => {
      const value = await run();
      let json = JSON.stringify({ value });
      for (const [name, real] of pairs) json = json.replaceAll(inner(real), name);
      // Long runs of one character (size limits) are written as `@@x*2000@@`.
      json = json.replace(RUNS, (run) => `@@${run[0]}*${run.length}@@`);
      answers[key] = json;
      return value;
    })();
  }
  if (!(key in answers)) throw new Error(`no recorded answer for ${key} in ${file}`);
  let json = JSON.stringify(answers[key]);
  json = json.replace(/@@([A-Za-z0-9 ])\*(\d+)@@/g, (_, c, n) => c.repeat(Number(n)));
  for (const [name, real] of pairs) json = json.replaceAll(name, inner(real));
  return JSON.parse(json).value;
}
