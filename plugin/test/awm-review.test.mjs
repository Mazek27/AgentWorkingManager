// lib/review.mjs (pure) and plugin/scripts/awm-review.mjs as a child process against a fake AWM server.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  computeVerdict,
  findingTitle,
  isDuplicate,
  LEVELS,
  levelFor,
  normalizeSummary,
  othersNote,
  parseReviewTitle,
  planApply,
  REVIEW_MODELS,
  scenarioNote,
  validateFindings,
} from '../scripts/lib/review.mjs';
import { argv } from './helpers/command.mjs';
import { HAS_GIT, makeRepo as makeTempRepo } from './helpers/git-repo.mjs';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(PLUGIN, 'scripts', 'awm-review.mjs');

const finding = (over = {}) => ({
  file: 'src/a.ts',
  line: 10,
  summary: 'Null deref when empty',
  verdict: 'confirmed',
  ...over,
});
const sub = (id, title, status = 'todo') => ({ id, taskId: 't1', title, status, notes: null, position: 0 });
const task = (over = {}) => ({
  id: 't1',
  projectId: 'p1',
  title: 'Fix login',
  status: 'in_progress',
  assignedAgentId: 'a1',
  createdAt: '2026-01-01T00:00:00.000Z',
  commits: [],
  subtasks: [],
  ...over,
});

describe('levelFor / LEVELS', () => {
  it('has the three levels with the documented models and limits', () => {
    expect(LEVELS).toEqual({
      low: { model: 'haiku', maxLines: 200 },
      medium: { model: 'sonnet', maxLines: 1000 },
      high: { model: 'opus', maxLines: Infinity },
    });
  });

  it('picks the first level that fits (200 / 201 / 1000 / 1001)', () => {
    expect(levelFor(0)).toEqual({ level: 'low', model: 'haiku' });
    expect(levelFor(200)).toEqual({ level: 'low', model: 'haiku' });
    expect(levelFor(201)).toEqual({ level: 'medium', model: 'sonnet' });
    expect(levelFor(1000)).toEqual({ level: 'medium', model: 'sonnet' });
    expect(levelFor(1001)).toEqual({ level: 'high', model: 'opus' });
    expect(levelFor(10_000_000)).toEqual({ level: 'high', model: 'opus' });
  });

  it('a valid override wins, an invalid one is ignored', () => {
    expect(levelFor(5000, 'low')).toEqual({ level: 'low', model: 'haiku' });
    expect(levelFor(1, 'high')).toEqual({ level: 'high', model: 'opus' });
    expect(levelFor(201, 'bogus')).toEqual({ level: 'medium', model: 'sonnet' });
    expect(levelFor(201, 'toString')).toEqual({ level: 'medium', model: 'sonnet' });
    expect(levelFor(201, undefined)).toEqual({ level: 'medium', model: 'sonnet' });
  });
});

describe('REVIEW_MODELS', () => {
  it('lists the reviewer models (REVIEW_MODELS in @awm/shared)', () => {
    const shared = readFileSync(join(PLUGIN, '..', 'packages', 'shared', 'src', 'index.ts'), 'utf8');
    const m = /export const REVIEW_MODELS = \[([^\]]+)\] as const/.exec(shared);
    expect(m).not.toBeNull();
    expect(REVIEW_MODELS).toEqual([...m[1].matchAll(/'([a-z]+)'/g)].map((x) => x[1]));
  });
});

describe('findingTitle / parseReviewTitle', () => {
  it('round trips with a line', () => {
    const t = findingTitle(finding());
    expect(t).toBe('review: src/a.ts:10 Null deref when empty');
    expect(parseReviewTitle(t)).toEqual({ file: 'src/a.ts', line: 10, summary: 'Null deref when empty' });
  });

  it('round trips without a line', () => {
    const t = findingTitle(finding({ line: undefined }));
    expect(t).toBe('review: src/a.ts Null deref when empty');
    expect(parseReviewTitle(t)).toEqual({ file: 'src/a.ts', line: null, summary: 'Null deref when empty' });
    expect(findingTitle(finding({ line: null }))).toBe(t);
  });

  it('keeps a Windows path as given (validateFindings normalizes it) and parses it', () => {
    const t = findingTitle(finding({ file: 'src\\win\\a.ts', line: 3 }));
    expect(t).toBe('review: src\\win\\a.ts:3 Null deref when empty');
    expect(parseReviewTitle(t)).toEqual({ file: 'src\\win\\a.ts', line: 3, summary: 'Null deref when empty' });
  });

  it('collapses whitespace and clips to 300 characters', () => {
    expect(findingTitle(finding({ summary: '  two\n\n lines\t here ' }))).toBe('review: src/a.ts:10 two lines here');
    const long = findingTitle(finding({ summary: 'x'.repeat(200), file: `f/${'d'.repeat(150)}.ts` }));
    expect(long.length).toBeLessThanOrEqual(300);
    expect(long.startsWith('review: f/')).toBe(true);
    expect(parseReviewTitle(long)).not.toBeNull();
  });

  it('parseReviewTitle returns null for other titles', () => {
    expect(parseReviewTitle('Wire the UI')).toBeNull();
    expect(parseReviewTitle('review: nosummary')).toBeNull();
    expect(parseReviewTitle('Review: a.ts:1 x')).toBeNull();
    expect(parseReviewTitle('')).toBeNull();
    expect(parseReviewTitle(undefined)).toBeNull();
  });

  it('a colon in the summary stays in the summary', () => {
    expect(parseReviewTitle('review: a.ts:12 fails: bad input')).toEqual({
      file: 'a.ts',
      line: 12,
      summary: 'fails: bad input',
    });
  });
});

describe('normalizeSummary / isDuplicate', () => {
  it('normalizes case, whitespace and trailing punctuation', () => {
    expect(normalizeSummary('  Null  DEREF\nwhen empty.;:! ')).toBe('null deref when empty');
  });

  it('same file and same normalized summary is a duplicate (also on different lines)', () => {
    expect(isDuplicate(finding({ line: 10 }), { file: 'src/a.ts', line: 400, summary: 'null deref when EMPTY.' })).toBe(
      true,
    );
  });

  it('same file with lines within 3 is a duplicate, 4 apart is not', () => {
    const other = { file: 'src/a.ts', line: 13, summary: 'something else entirely' };
    expect(isDuplicate(finding({ line: 10 }), other)).toBe(true);
    expect(isDuplicate(finding({ line: 10 }), { ...other, line: 7 })).toBe(true);
    expect(isDuplicate(finding({ line: 10 }), { ...other, line: 14 })).toBe(false);
  });

  it('needs both lines for the proximity rule', () => {
    expect(isDuplicate(finding({ line: undefined }), { file: 'src/a.ts', line: 10, summary: 'different' })).toBe(false);
    expect(isDuplicate(finding({ line: 10 }), { file: 'src/a.ts', line: null, summary: 'different' })).toBe(false);
  });

  it('a different file is never a duplicate', () => {
    expect(isDuplicate(finding(), { file: 'src/b.ts', line: 10, summary: 'Null deref when empty' })).toBe(false);
  });

  it('compares Windows and POSIX separators as equal', () => {
    expect(isDuplicate(finding({ file: 'src\\a.ts' }), { file: 'src/a.ts', line: 10, summary: 'x' })).toBe(true);
  });
});

describe('validateFindings', () => {
  it('accepts { findings: [...] } and a bare array; normalizes the file and keeps optional fields', () => {
    const f = { file: 'src\\a.ts', line: 3, summary: 'Bug', verdict: 'confirmed', scenario: 'call x()' };
    const a = validateFindings({ findings: [f] });
    const b = validateFindings([f]);
    expect(a).toEqual(b);
    expect(a.invalid).toEqual([]);
    expect(a.valid).toEqual([
      { file: 'src/a.ts', line: 3, summary: 'Bug', verdict: 'confirmed', scenario: 'call x()' },
    ]);
  });

  it('optional line and scenario may be missing or null', () => {
    const r = validateFindings([
      { file: 'a.ts', summary: 'S', verdict: 'rejected' },
      { file: 'b.ts', line: null, scenario: null, summary: 'S', verdict: 'uncertain' },
    ]);
    expect(r.invalid).toEqual([]);
    expect(r.valid).toHaveLength(2);
    expect(r.valid[0].line).toBeUndefined();
  });

  it('reports each bad item with its index and a message', () => {
    const r = validateFindings([
      finding(), // 0 ok
      { summary: 'no file', verdict: 'confirmed' }, // 1
      { file: '', summary: 'empty file', verdict: 'confirmed' }, // 2
      { file: 'a.ts', summary: '', verdict: 'confirmed' }, // 3
      { file: 'a.ts', summary: 'x'.repeat(201), verdict: 'confirmed' }, // 4
      { file: 'a.ts', summary: 'ok', verdict: 'maybe' }, // 5
      { file: 'a.ts', summary: 'ok', verdict: 'confirmed', line: 0 }, // 6
      { file: 'a.ts', summary: 'ok', verdict: 'confirmed', line: 1.5 }, // 7
      { file: 'a.ts', summary: 'ok', verdict: 'confirmed', scenario: 'x'.repeat(20001) }, // 8
      { file: 'a.ts', summary: 'ok', verdict: 'confirmed', scenario: 5 }, // 9
      'text', // 10
      null, // 11
    ]);
    expect(r.valid).toHaveLength(1);
    expect(r.invalid.map((i) => i.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    for (const i of r.invalid) expect(i.error).toEqual(expect.any(String));
    expect(r.invalid[0].error).toContain('file');
    expect(r.invalid[4].error).toContain('verdict');
  });

  it('a non-array, non-{findings} document is one invalid entry', () => {
    for (const bad of [null, 'x', 5, {}, { findings: 'no' }]) {
      const r = validateFindings(bad);
      expect(r.valid).toEqual([]);
      expect(r.invalid).toHaveLength(1);
    }
  });

  it('an empty list is valid and empty', () => {
    expect(validateFindings({ findings: [] })).toEqual({ valid: [], invalid: [] });
  });
});

describe('planApply', () => {
  it('creates new confirmed findings and passes uncertain/rejected through as others', () => {
    const fs = [
      finding(),
      finding({ file: 'b.ts', summary: 'Maybe', verdict: 'uncertain' }),
      finding({ file: 'c.ts', summary: 'No', verdict: 'rejected' }),
    ];
    const plan = planApply(fs, []);
    expect(plan.create).toEqual([{ finding: fs[0], title: 'review: src/a.ts:10 Null deref when empty' }]);
    expect(plan.skipped).toEqual([]);
    expect(plan.others).toEqual([fs[1], fs[2]]);
  });

  it('skips findings that match an existing review subtask of any status', () => {
    const existing = [
      sub('s1', 'review: src/a.ts:10 Null deref when empty', 'done'),
      sub('s2', 'review: src/b.ts:50 Off by one in loop', 'todo'),
      sub('s3', 'Plain step src/c.ts:1 Whatever'),
    ];
    const plan = planApply(
      [
        finding({ line: 11, summary: 'Reworded but same spot' }), // line within 3 of s1
        finding({ file: 'src/b.ts', line: 400, summary: 'off by one in loop.' }), // same summary as s2
        finding({ file: 'src/c.ts', line: 1, summary: 'Whatever' }), // s3 is not a review subtask
      ],
      existing,
    );
    expect(plan.create.map((c) => c.title)).toEqual(['review: src/c.ts:1 Whatever']);
    expect(plan.skipped).toEqual([
      {
        title: 'review: src/a.ts:11 Reworded but same spot',
        existingTitle: 'review: src/a.ts:10 Null deref when empty',
        existingStatus: 'done',
      },
      {
        title: 'review: src/b.ts:400 off by one in loop.',
        existingTitle: 'review: src/b.ts:50 Off by one in loop',
        existingStatus: 'todo',
      },
    ]);
  });

  it('also dedupes confirmed findings within the batch (first wins)', () => {
    const plan = planApply(
      [
        finding({ line: 10, summary: 'A' }),
        finding({ line: 12, summary: 'B different' }),
        finding({ line: 90, summary: 'a.' }),
        finding({ file: 'other.ts', line: 10, summary: 'A' }),
      ],
      [],
    );
    expect(plan.create.map((c) => c.title)).toEqual(['review: src/a.ts:10 A', 'review: other.ts:10 A']);
    expect(plan.skipped.map((s) => s.title)).toEqual(['review: src/a.ts:12 B different', 'review: src/a.ts:90 a.']);
    expect(plan.skipped[0].existingTitle).toBe('review: src/a.ts:10 A');
  });

  it('a clipped existing title and the same long finding are still duplicates', () => {
    const long = finding({ summary: 'y'.repeat(200), file: `f/${'d'.repeat(150)}.ts`, line: undefined });
    const t = findingTitle(long);
    expect(planApply([long], [sub('s1', t, 'done')]).create).toEqual([]);
  });

  it('an exact title match is a duplicate even when the title does not parse (file with spaces)', () => {
    const f = finding({ file: 'my dir/a b.ts', line: 5 });
    const plan = planApply([f], [sub('s1', findingTitle(f), 'todo')]);
    expect(plan.create).toEqual([]);
    expect(plan.skipped).toHaveLength(1);
  });

  it('a path with spaces: near-line and reworded duplicates of an existing subtask are skipped', () => {
    const existing = [sub('s1', 'review: my dir/a b.ts:5 Off by one in loop', 'todo')];
    const near = finding({ file: 'my dir/a b.ts', line: 7, summary: 'Something else entirely' });
    const reworded = finding({ file: 'my dir/a b.ts', line: 99, summary: 'off by one in LOOP.' });
    const far = finding({ file: 'my dir/a b.ts', line: 50, summary: 'Unrelated problem' });
    const plan = planApply([near, reworded, far], existing);
    expect(plan.create.map((c) => c.title)).toEqual(['review: my dir/a b.ts:50 Unrelated problem']);
    expect(plan.skipped.map((s) => s.existingTitle)).toEqual([existing[0].title, existing[0].title]);
  });

  it('a path with spaces: duplicates within the batch are skipped too, and a line-less title matches', () => {
    const a = finding({ file: 'my dir/a b.ts', line: 5, summary: 'First' });
    const b = finding({ file: 'my dir/a b.ts', line: 6, summary: 'Second, nearby' });
    const c = finding({ file: 'my dir/a b.ts', line: undefined, summary: 'Third' });
    const plan = planApply([a, b, c], [sub('s1', 'review: my dir/a b.ts Third', 'done')]);
    expect(plan.create.map((x) => x.title)).toEqual(['review: my dir/a b.ts:5 First']);
    expect(plan.skipped.map((s) => s.existingStatus)).toEqual(['batch', 'done']);
  });

  it('attach: a skipped finding with a scenario gets it attached to an existing subtask without notes (once)', () => {
    const existing = [
      { ...sub('s1', 'review: src/a.ts:10 Null deref', 'todo'), notes: null },
      { ...sub('s2', 'review: src/b.ts:1 Has notes', 'todo'), notes: 'already' },
    ];
    const plan = planApply(
      [
        finding({ line: 10, summary: 'null deref', scenario: 'call f(null)' }),
        finding({ line: 11, summary: 'again', scenario: 'second scenario' }),
        finding({ file: 'src/b.ts', line: 1, summary: 'Has notes', scenario: 'lost?' }),
        finding({ file: 'src/c.ts', line: 1, summary: 'No scenario' }),
      ],
      [...existing, sub('s3', 'review: src/c.ts:1 No scenario')],
    );
    expect(plan.create).toEqual([]);
    expect(plan.attach).toEqual([{ subtaskId: 's1', text: 'call f(null)' }]);
  });

  it('attach: never on a near-line or differently worded review: subtask without notes', () => {
    const existing = [
      { ...sub('s1', 'review: src/a.ts:10 Null deref', 'todo'), notes: null },
      { ...sub('s2', 'review: src/b.ts:5 Hand made remark', 'todo'), notes: '' },
    ];
    const plan = planApply(
      [
        finding({ line: 12, summary: 'null deref', scenario: 'near line' }),
        finding({ file: 'src/b.ts', line: 5, summary: 'hand made remark', scenario: 'same finding' }),
        finding({ file: 'src/b.ts', line: 6, summary: 'other words', scenario: 'near' }),
      ],
      existing,
    );
    expect(plan.create).toEqual([]);
    expect(plan.attach).toEqual([{ subtaskId: 's2', text: 'same finding' }]);
  });

  it('ignores deleted subtasks', () => {
    const plan = planApply(
      [finding()],
      [{ ...sub('s1', 'review: src/a.ts:10 Null deref when empty'), deletedAt: '2026-01-01T00:00:00.000Z' }],
    );
    expect(plan.create).toHaveLength(1);
  });
});

describe('severity and computeVerdict', () => {
  it('validateFindings keeps a valid severity and rejects others', () => {
    const { valid, invalid } = validateFindings([
      finding({ severity: 'high' }),
      finding({ severity: 'critical' }),
      finding({ severity: null }),
    ]);
    expect(valid.map((f) => f.severity)).toEqual(['high', undefined]);
    expect(invalid).toEqual([{ index: 1, error: 'severity must be low, medium or high' }]);
  });

  it('scenarioNote puts the severity first', () => {
    expect(scenarioNote(finding({ severity: 'low', scenario: 'steps' }))).toBe('Severity: low\n\nsteps');
    expect(scenarioNote(finding({ scenario: 'steps' }))).toBe('steps');
    expect(scenarioNote(finding({ severity: 'high' }))).toBe('Severity: high');
    expect(scenarioNote(finding())).toBe('');
  });

  // the same cases as reviewFindingsSummary in @awm/shared (packages/shared): the two must never drift
  const c = (verdict, severity) => finding({ verdict, ...(severity ? { severity } : {}) });
  it.each([
    [[], 'low', 'pass', 'none'],
    [[c('confirmed', 'low')], 'low', 'pass', 'low'],
    [[c('confirmed', 'medium')], 'low', 'fail', 'medium'],
    [[c('confirmed')], 'low', 'fail', 'medium'], // missing severity = medium
    [[c('confirmed')], 'medium', 'pass', 'medium'],
    [[c('confirmed', 'high')], 'medium', 'fail', 'high'],
    [[c('confirmed', 'high')], 'high', 'pass', 'high'],
    [[c('confirmed', 'low')], 'none', 'fail', 'low'],
    [[], 'none', 'pass', 'none'],
    [[c('uncertain', 'high'), c('rejected', 'high')], 'none', 'pass', 'none'], // uncertain/rejected never fail
    [[c('confirmed', 'low'), c('confirmed', 'high'), c('confirmed', 'medium')], 'medium', 'fail', 'high'],
  ])('computeVerdict(%j, %s) -> %s, max %s', (findings, max, verdict, maxSeverity) => {
    expect(computeVerdict(findings, max)).toMatchObject({ verdict, maxSeverity });
  });

  it('counts every status and adds filed', () => {
    expect(computeVerdict([c('confirmed'), c('uncertain'), c('uncertain'), c('rejected')], 'high', 3).counts).toEqual({
      confirmed: 1,
      uncertain: 2,
      rejected: 1,
      filed: 3,
    });
  });
});

describe('othersNote', () => {
  it('lists uncertain/rejected findings under the header', () => {
    const others = [
      finding({
        file: 'b.ts',
        line: 7,
        summary: 'Maybe racy',
        verdict: 'uncertain',
        scenario: 'first line\nsecond line',
      }),
      finding({ file: 'c.ts', line: undefined, summary: 'Fine actually', verdict: 'rejected' }),
    ];
    const long = 'z'.repeat(300);
    others.push(finding({ file: 'd.ts', line: 1, summary: 'Long', verdict: 'uncertain', scenario: long }));
    const note = othersNote({ level: 'medium', baseSha: '0123456789abcdef', others, createdCount: 2 });
    expect(note).toBe(
      [
        'Review (medium, base `0123456`): 2 finding(s) filed as review: subtasks; 3 uncertain/rejected not filed:',
        '- `b.ts:7` Maybe racy (uncertain): first line',
        '- `c.ts` Fine actually (rejected)',
        `- \`d.ts:1\` Long (uncertain): ${'z'.repeat(199)}…`,
      ].join('\n'),
    );
  });

  it('clips the note to 20000 chars (the server limit) at a whole line, ending with "… and N more"', () => {
    const others = Array.from({ length: 200 }, (_, i) =>
      finding({
        file: `src/f${i}.ts`,
        line: i + 1,
        summary: 's'.repeat(150),
        verdict: 'uncertain',
        scenario: 'x'.repeat(250),
      }),
    );
    const note = othersNote({ level: 'high', baseSha: 'abcdef0123', others, createdCount: 0 });
    expect(note.length).toBeLessThanOrEqual(20000);
    const lines = note.split('\n');
    const listed = lines.filter((l) => l.startsWith('- `src/f'));
    expect(listed.length).toBeGreaterThan(10);
    expect(listed.length).toBeLessThan(200);
    expect(lines.at(-1)).toBe(`… and ${200 - listed.length} more`);
    expect(lines.at(-2)).toBe(listed.at(-1));
    // the next line would not have fitted
    expect(note.length + 500).toBeGreaterThan(20000);
    // just under the limit nothing is cut
    const few = othersNote({ level: 'high', baseSha: 'abcdef0123', others: others.slice(0, 5), createdCount: 0 });
    expect(few).not.toContain('more');
    expect(few.split('\n')).toHaveLength(6);
  });

  it('no issues at all', () => {
    expect(othersNote({ level: 'low', baseSha: 'abcdef0123', others: [], createdCount: 0 })).toBe(
      'Review (low, base `abcdef0`): no issues found.',
    );
  });

  it('nothing else to say when findings were filed (or all skipped as duplicates)', () => {
    expect(othersNote({ level: 'low', baseSha: 'abcdef0123', others: [], createdCount: 3 })).toBe('');
    expect(othersNote({ level: 'low', baseSha: 'abcdef0123', others: [], createdCount: 0, skippedCount: 2 })).toBe('');
  });

  it('copes with a missing level or base sha', () => {
    expect(othersNote({ others: [], createdCount: 0 })).toBe('Review: no issues found.');
    expect(othersNote({ baseSha: 'abcdef0123', others: [], createdCount: 0 })).toBe(
      'Review (base `abcdef0`): no issues found.',
    );
  });
});

// ---------------------------------------------------------------------------
// awm-review.mjs as a child process
// ---------------------------------------------------------------------------

let server;
let fakeUrl;
let routes; // { 'GET /api/tasks/t1?activityLimit=0': (body) => [status, json] }
let requests;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, body, agent: req.headers['x-awm-agent-id'] });
      const handler = routes[`${req.method} ${req.url}`];
      const [status, json] = handler ? handler(body) : [404, { error: 'Task not found: nope' }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(
  () =>
    new Promise((r) => {
      server.closeAllConnections();
      server.close(r);
    }),
);

let dir;
beforeEach(() => {
  routes = {};
  requests = [];
  dir = mkdtempSync(join(tmpdir(), 'awm review ł-'));
  return () => rmSync(dir, { recursive: true, force: true });
});

function runReview(args, { url = fakeUrl, cwd = dir, stdin, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(...argv(SCRIPT, ...args), {
      cwd,
      env: { ...process.env, AWM_URL: url, AWM_HOME: dir, AWM_TOKEN: '', AWM_AGENT_ID: '', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(stdin ?? '');
  });
}

const makeRepo = () => makeTempRepo({ parent: dir });

describe('awm-review.mjs apply', () => {
  const fakeCreate = (body) => [
    201,
    body.titles.map((title, i) => ({ id: `new${i}`, taskId: 't1', title, status: 'todo', notes: null, position: i })),
  ];

  const runApply = (args, opts) => runReview(['apply', ...args], opts);

  function setup(subtasks = []) {
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, task({ subtasks })];
    routes['POST /api/tasks/t1/subtasks'] = fakeCreate;
    routes['POST /api/tasks/t1/notes'] = () => [200, { id: 't1' }];
  }

  const findings = [
    finding({ file: 'src\\a.ts', line: 10, summary: 'Null deref', scenario: 'call f(null)\nthrows' }),
    finding({ file: 'src/b.ts', line: 5, summary: 'No scenario here' }),
    finding({ file: 'src/c.ts', line: 7, summary: 'Maybe racy', verdict: 'uncertain', scenario: 'two writers\nmore' }),
    finding({ file: 'src/d.ts', line: 9, summary: 'Duplicate of old', verdict: 'confirmed' }),
  ];

  it('files the confirmed findings, adds scenario notes and one aggregated note (stdin)', async () => {
    setup([sub('old1', 'review: src/d.ts:9 Duplicate of old', 'done')]);
    const r = await runApply(
      ['--task', 't1', '--agent', 'ag1', '--level', 'medium', '--base-sha', 'abcdef0123456', '--findings', '-'],
      {
        stdin: `﻿${JSON.stringify({ findings })}`,
      },
    );
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.created).toEqual([
      { subtaskId: 'new0', title: 'review: src/a.ts:10 Null deref' },
      { subtaskId: 'new1', title: 'review: src/b.ts:5 No scenario here' },
    ]);
    expect(out.skipped).toEqual([
      {
        title: 'review: src/d.ts:9 Duplicate of old',
        existingTitle: 'review: src/d.ts:9 Duplicate of old',
        existingStatus: 'done',
      },
    ]);
    expect(out.invalid).toEqual([]);
    expect(out.noteAdded).toBe(true);

    expect(requests.map((q) => `${q.method} ${q.url}`)).toEqual([
      'GET /api/tasks/t1?activityLimit=0',
      'POST /api/tasks/t1/subtasks',
      'POST /api/tasks/t1/notes',
      'POST /api/tasks/t1/notes',
    ]);
    expect(requests[1].body).toEqual({
      titles: ['review: src/a.ts:10 Null deref', 'review: src/b.ts:5 No scenario here'],
    });
    expect(requests[2].body).toEqual({ text: 'call f(null)\nthrows', subtaskId: 'new0' });
    expect(requests[3].body.subtaskId).toBeUndefined();
    expect(requests[3].body.text).toBe(
      'Review (medium, base `abcdef0`): 2 finding(s) filed as review: subtasks; 1 uncertain/rejected not filed:\n- `src/c.ts:7` Maybe racy (uncertain): two writers',
    );
    // the writes carry the agent header
    expect(requests.slice(1).map((q) => q.agent)).toEqual(['ag1', 'ag1', 'ag1']);
  });

  it('reads the findings from a file and falls back to AWM_AGENT_ID', async () => {
    setup();
    const file = join(dir, 'f ł.json');
    writeFileSync(file, `﻿${JSON.stringify([finding({ scenario: 's' })])}`);
    const r = await runApply(['--task', 't1', '--findings', file], { env: { AWM_AGENT_ID: 'envagent' } });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).created).toHaveLength(1);
    expect(requests.slice(1).map((q) => q.agent)).toEqual(['envagent', 'envagent']); // subtasks + scenario note, no aggregated note
    expect(JSON.parse(r.stdout).noteAdded).toBe(false);
  });

  it('accepts two leading BOMs on stdin (Windows PowerShell 5.1) and in a file', async () => {
    setup();
    const doc = `﻿﻿${JSON.stringify([finding({ scenario: 's' })])}`;
    const viaStdin = await runApply(['--task', 't1', '--agent', 'ag1', '--findings', '-'], { stdin: doc });
    expect(viaStdin.stderr).toBe('');
    expect(viaStdin.code).toBe(0);
    expect(JSON.parse(viaStdin.stdout).created).toHaveLength(1);
    const file = join(dir, 'two boms.json');
    writeFileSync(file, doc);
    const viaFile = await runApply(['--task', 't1', '--agent', 'ag1', '--findings', file]);
    expect(viaFile.code).toBe(0);
  });

  it('a failing scenario note after the subtasks POST: exit 2 and a JSON line on stderr with what was written', async () => {
    setup();
    let notes = 0;
    routes['POST /api/tasks/t1/notes'] = () => (++notes === 1 ? [200, { id: 't1' }] : [500, { error: 'boom' }]);
    const two = [
      finding({ line: 1, summary: 'One', scenario: 'a' }),
      finding({ file: 'src/b.ts', line: 2, summary: 'Two', scenario: 'b' }),
    ];
    const r = await runApply(['--task', 't1', '--agent', 'ag1', '--findings', '-'], { stdin: JSON.stringify(two) });
    expect(r.code).toBe(2);
    expect(r.stdout).toBe('');
    const lines = r.stderr.trim().split('\n');
    const state = JSON.parse(lines[0]);
    expect(state).toMatchObject({
      partialFailure: true,
      created: [
        { subtaskId: 'new0', title: 'review: src/a.ts:1 One' },
        { subtaskId: 'new1', title: 'review: src/b.ts:2 Two' },
      ],
      notesPosted: ['new0'],
    });
    expect(state.error).toContain('HTTP 500');
    expect(lines.slice(1).join('\n')).toContain('awm-review:');
  });

  it('re-run: a duplicate of a review subtask without notes gets the scenario note', async () => {
    setup([{ ...sub('old1', 'review: src/a.ts:10 Null deref', 'todo'), notes: null }]);
    const r = await runApply(['--task', 't1', '--agent', 'ag1', '--findings', '-'], {
      stdin: JSON.stringify([finding({ line: 10, summary: 'null deref', scenario: 'call f(null)' })]),
    });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.created).toEqual([]);
    expect(out.skipped).toHaveLength(1);
    expect(out.attached).toEqual(['old1']);
    expect(requests.map((q) => `${q.method} ${q.url}`)).toEqual([
      'GET /api/tasks/t1?activityLimit=0',
      'POST /api/tasks/t1/notes',
    ]);
    expect(requests[1].body).toEqual({ text: 'call f(null)', subtaskId: 'old1' });
  });

  it('no findings at all posts the "no issues found" note and creates nothing', async () => {
    setup();
    const r = await runApply(['--task', 't1', '--agent', 'ag1', '--level', 'low', '--findings', '-'], {
      stdin: '{"findings":[]}',
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({
      created: [],
      skipped: [],
      attached: [],
      invalid: [],
      noteAdded: true,
      verdict: 'pass',
      recorded: false,
    });
    expect(requests.map((q) => `${q.method} ${q.url}`)).toEqual([
      'GET /api/tasks/t1?activityLimit=0',
      'POST /api/tasks/t1/notes',
    ]);
    expect(requests[1].body.text).toBe('Review (low): no issues found.');
  });

  it('valid and invalid findings: the valid ones are filed, the invalid ones reported', async () => {
    setup();
    const r = await runApply(['--task', 't1', '--agent', 'ag1', '--findings', '-'], {
      stdin: JSON.stringify([finding(), { file: 'x.ts', summary: 's', verdict: 'nope' }]),
    });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.created).toHaveLength(1);
    expect(out.invalid).toEqual([{ index: 1, error: expect.stringContaining('verdict') }]);
  });

  it('only invalid findings: exit 1 and nothing is sent', async () => {
    const r = await runApply(['--task', 't1', '--agent', 'ag1', '--findings', '-'], {
      stdin: JSON.stringify([{ file: 'x.ts', summary: 's', verdict: 'nope' }]),
    });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('awm-review:');
    expect(r.stderr).toContain('verdict');
    expect(r.stderr).toContain('usage: node awm-review.mjs');
    expect(requests).toHaveLength(0);
  });

  it('exit 1 for bad JSON, a missing file, a missing agent, a bad level and a missing --findings (nothing sent)', async () => {
    const bad = await runApply(['--task', 't1', '--agent', 'ag1', '--findings', '-'], { stdin: '{nope' });
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('not valid JSON');
    const missing = await runApply(['--task', 't1', '--agent', 'ag1', '--findings', join(dir, 'absent.json')]);
    expect(missing.code).toBe(1);
    const noAgent = await runApply(['--task', 't1', '--findings', '-'], { stdin: '[]' });
    expect(noAgent.code).toBe(1);
    expect(noAgent.stderr).toContain('--agent');
    const badLevel = await runApply(['--task', 't1', '--agent', 'ag1', '--level', 'extreme', '--findings', '-'], {
      stdin: '[]',
    });
    expect(badLevel.code).toBe(1);
    const noFindings = await runApply(['--task', 't1', '--agent', 'ag1']);
    expect(noFindings.code).toBe(1);
    const noTask = await runApply(['--agent', 'ag1', '--findings', '-'], { stdin: '[]' });
    expect(noTask.code).toBe(1);
    expect(requests).toHaveLength(0);
  });

  it('exit 2 with the server address when the task is unknown (404)', async () => {
    const r = await runApply(['--task', 'nope', '--agent', 'ag1', '--findings', '-'], {
      stdin: JSON.stringify([finding()]),
    });
    expect(r.code).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('awm-review:');
    expect(r.stderr).toContain('HTTP 404');
    expect(r.stderr).toContain(`(AWM at ${fakeUrl})`);
    expect(requests.map((q) => q.method)).toEqual(['GET']);
  });

  it('exit 2 when creating the subtasks fails', async () => {
    setup();
    routes['POST /api/tasks/t1/subtasks'] = () => [500, { error: 'boom' }];
    const r = await runApply(['--task', 't1', '--agent', 'ag1', '--findings', '-'], {
      stdin: JSON.stringify([finding()]),
    });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('HTTP 500');
  });

  it('exit 2 when the server answers with fewer subtasks than titles', async () => {
    setup();
    routes['POST /api/tasks/t1/subtasks'] = () => [201, []];
    const r = await runApply(['--task', 't1', '--agent', 'ag1', '--findings', '-'], {
      stdin: JSON.stringify([finding()]),
    });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('awm-review:');
  });
});

describe('awm-review.mjs apply: review record', () => {
  const fakeCreate = (body) => [
    201,
    body.titles.map((title, i) => ({ id: `new${i}`, taskId: 't1', title, status: 'todo', notes: null, position: i })),
  ];
  const fs = [
    finding({ severity: 'high', scenario: 's' }),
    finding({ file: 'src/b.ts', summary: 'minor', severity: 'low' }),
    finding({ file: 'src/c.ts', summary: 'maybe', verdict: 'uncertain' }),
  ];

  function setup(gates) {
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, task()];
    routes['GET /api/projects/p1'] = () => [200, { id: 'p1', gates }];
    routes['POST /api/tasks/t1/subtasks'] = fakeCreate;
    routes['POST /api/tasks/t1/notes'] = () => [200, { id: 't1' }];
  }
  const apply = (repo, extra = [], opts = {}) =>
    runReview(['apply', '--task', 't1', '--agent', 'ag1', '--cwd', repo, '--findings', '-', ...extra], {
      stdin: JSON.stringify({ findings: fs }),
      ...opts,
    });
  const recordOf = () => requests.find((q) => q.url === '/api/tasks/t1/review-record');

  function repoWithCommit() {
    const r = makeRepo();
    r.write('a.txt', 'one\n');
    const sha = r.commit('2026-01-01T10:00:00Z', 'first');
    return { ...r, sha };
  }

  it.skipIf(!HAS_GIT)('posts the record for HEAD with the gate model, focus and severity rule', async () => {
    const { repo, sha } = repoWithCommit();
    setup({
      enabled: true,
      review: { enabled: true, focus: 'security', model: 'opus', maxFindingsSeverity: 'high', steps: ['pr-merge'] },
    });
    routes['POST /api/tasks/t1/review-record'] = () => [200, { gateCheck: {}, unchanged: false, noteEntryId: 'n1' }];
    const r = await apply(repo, ['--level', 'low', '--model', 'opus']);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({
      verdict: 'pass',
      recorded: true,
      maxSeverity: 'high',
      counts: { confirmed: 2, uncertain: 1, rejected: 0, filed: 2 },
    });
    const rec = recordOf();
    expect(rec.agent).toBe('ag1');
    expect(rec.body).toEqual({
      sha,
      dirty: false,
      verdict: 'pass',
      focus: 'security',
      model: 'opus',
      level: 'low',
      counts: { confirmed: 2, uncertain: 1, rejected: 0, filed: 2 },
      maxSeverity: 'high',
    });
    // the severity is the first line of the scenario note
    expect(requests.find((q) => q.url === '/api/tasks/t1/notes').body.text).toBe('Severity: high\n\ns');
  });

  it.skipIf(!HAS_GIT)(
    'a gate that forces a model rejects a missing or different --model, nothing written',
    async () => {
      const { repo } = repoWithCommit();
      setup({
        enabled: true,
        review: { enabled: true, focus: 'any', model: 'fable', maxFindingsSeverity: 'low', steps: ['pr-merge'] },
      });
      for (const extra of [['--model', 'haiku'], []]) {
        const r = await apply(repo, ['--level', 'low', ...extra]);
        expect(r.code).toBe(1);
        expect(r.stderr).toContain('--model fable');
      }
      expect(requests.filter((q) => q.method === 'POST')).toEqual([]);
    },
  );

  it.skipIf(!HAS_GIT)(
    'fails above the tolerated severity (default low); --model/--focus are used without a gate model; dirty is flagged',
    async () => {
      const { repo, write } = repoWithCommit();
      write('a.txt', 'changed\n');
      setup(undefined);
      routes['POST /api/tasks/t1/review-record'] = () => [200, { gateCheck: {}, unchanged: false, noteEntryId: null }];
      const out = JSON.parse(
        (await apply(repo, ['--level', 'medium', '--model', 'sonnet', '--focus', 'correctness'])).stdout,
      );
      expect(out).toMatchObject({ verdict: 'fail', recorded: true, maxSeverity: 'high' });
      expect(recordOf().body).toMatchObject({
        dirty: true,
        verdict: 'fail',
        focus: 'correctness',
        model: 'sonnet',
        level: 'medium',
      });
    },
  );

  it.skipIf(!HAS_GIT)("without --model the level's model is sent, never null", async () => {
    const { repo } = repoWithCommit();
    setup(undefined);
    routes['POST /api/tasks/t1/review-record'] = () => [200, {}];
    await apply(repo, ['--level', 'high']);
    expect(recordOf().body).toMatchObject({ model: 'opus', level: 'high', focus: 'any' });
  });

  it.skipIf(!HAS_GIT)('an old server (404) is not fatal: exit 0, recorded false with the reason', async () => {
    const { repo } = repoWithCommit();
    setup(undefined);
    const r = await apply(repo, ['--level', 'low']);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.recorded).toBe(false);
    expect(out.recordError).toContain('404');
    expect(out.created).toHaveLength(2);
    expect(out.verdict).toBe('fail');
  });

  it('outside a git repository: recorded false, no POST', async () => {
    setup(undefined);
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    const r = await apply(plain, ['--level', 'low']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({
      recorded: false,
      recordError: 'not inside a git repository',
      verdict: 'fail',
    });
    expect(recordOf()).toBeUndefined();
  });

  it.skipIf(!HAS_GIT)(
    'an enabled gate with a model the plugin does not know fails before filing anything',
    async () => {
      const { repo } = repoWithCommit();
      setup({ enabled: true, review: { enabled: true, model: 'mythos', steps: ['pr-merge'] } });
      const r = await apply(repo, ['--level', 'low']);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain('mythos');
      expect(requests.filter((q) => q.method === 'POST')).toEqual([]);
    },
  );

  it('exit 1 for a bad --focus or --model (nothing sent)', async () => {
    expect((await apply(dir, ['--focus', 'x'])).code).toBe(1);
    expect((await apply(dir, ['--model', 'gpt'])).code).toBe(1);
    expect(requests).toEqual([]);
  });
});

describe('awm-review.mjs scope', () => {
  it.skipIf(!HAS_GIT)('prints the review scope for a task in a repo (read-only)', async () => {
    const { repo, commit, write } = makeRepo();
    write('a.txt', 'one\n');
    const c1 = commit('2026-01-01T10:00:00Z', 'first');
    write('a.txt', 'one\ntwo\n');
    commit('2026-01-03T10:00:00Z', 'second');
    write('new ł.txt', 'n\n'); // untracked
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [
      200,
      task({
        subtasks: [
          sub('s1', 'review: a.txt:2 Old finding', 'done'),
          sub('s2', 'Plain step'),
          sub('s3', 'review: b.txt Another one', 'todo'),
        ],
      }),
    ];
    routes['GET /api/tasks/t1/activity?limit=200'] = () => [
      200,
      [{ id: 'x1', type: 'task.claimed', agentId: 'a1', createdAt: '2026-01-02T00:00:00.000Z' }],
    ];
    const r = await runReview(['scope', '--task', 't1', '--cwd', repo]);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(r.stdout.trim().split('\n')).toHaveLength(1);
    const out = JSON.parse(r.stdout);
    expect(out).toEqual({
      taskId: 't1',
      title: 'Fix login',
      base: { ref: c1, sha: c1, source: 'claim' },
      diffCommand: `git diff ${c1}`,
      files: [{ path: 'a.txt', insertions: 1, deletions: 0 }],
      untracked: ['new ł.txt'],
      stat: { files: 1, insertions: 1, deletions: 0, lines: 1 },
      level: 'low',
      model: 'haiku',
      focus: 'any',
      reviewGate: null,
      existingReview: ['review: a.txt:2 Old finding', 'review: b.txt Another one'],
    });
    expect(requests.map((q) => q.method)).toEqual(['GET', 'GET', 'GET']);
  });

  it.skipIf(!HAS_GIT)(
    "reports the review gate; its model overrides the level's and --focus overrides its focus",
    async () => {
      const { repo, commit, write } = makeRepo();
      write('a.txt', 'one\n');
      commit('2026-01-01T10:00:00Z', 'first');
      write('a.txt', 'one\ntwo\n');
      commit('2026-01-03T10:00:00Z', 'second');
      routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, task()];
      routes['GET /api/tasks/t1/activity?limit=200'] = () => [200, []];
      const review = {
        enabled: true,
        focus: 'security',
        model: 'opus',
        maxFindingsSeverity: 'medium',
        steps: ['pr-merge'],
      };
      routes['GET /api/projects/p1'] = () => [200, { id: 'p1', gates: { enabled: true, review } }];
      const out = JSON.parse((await runReview(['scope', '--task', 't1', '--cwd', repo])).stdout);
      expect(out).toMatchObject({
        level: 'low',
        model: 'opus',
        focus: 'security',
        reviewGate: { enabled: true, focus: 'security', model: 'opus', maxFindingsSeverity: 'medium' },
      });
      const forced = JSON.parse(
        (await runReview(['scope', '--task', 't1', '--cwd', repo, '--focus', 'correctness'])).stdout,
      );
      expect(forced.focus).toBe('correctness');
      review.enabled = false; // a disabled gate forces nothing
      const off = JSON.parse((await runReview(['scope', '--task', 't1', '--cwd', repo])).stdout);
      expect(off).toMatchObject({ model: 'haiku', focus: 'any', reviewGate: { enabled: false } });
      expect((await runReview(['scope', '--task', 't1', '--cwd', repo, '--focus', 'bogus'])).code).toBe(1);

      review.model = 'mythos'; // a disabled gate with an unknown model breaks nothing
      expect((await runReview(['scope', '--task', 't1', '--cwd', repo])).code).toBe(0);
      review.enabled = true;
      const unknown = await runReview(['scope', '--task', 't1', '--cwd', repo]);
      expect(unknown.code).not.toBe(0);
      expect(unknown.stderr).toContain('mythos');
      review.model = 'fable';
      const fable = JSON.parse((await runReview(['scope', '--task', 't1', '--cwd', repo])).stdout);
      expect(fable.model).toBe('fable');
    },
  );

  it.skipIf(!HAS_GIT)('--base and --level override; a large diff picks a bigger level', async () => {
    const { repo, commit, write } = makeRepo();
    write('a.txt', 'one\n');
    const c1 = commit('2026-01-01T10:00:00Z', 'first');
    write('big.txt', `${Array.from({ length: 250 }, (_, i) => `line ${i}`).join('\n')}\n`);
    commit('2026-01-03T10:00:00Z', 'second');
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, task()];
    routes['GET /api/tasks/t1/activity?limit=200'] = () => [200, []];
    const auto = JSON.parse((await runReview(['scope', '--task', 't1', '--cwd', repo, '--base', c1])).stdout);
    expect(auto).toMatchObject({
      base: { ref: c1, source: 'arg' },
      stat: { files: 1, insertions: 250, deletions: 0, lines: 250 },
      level: 'medium',
      model: 'sonnet',
    });
    const forced = JSON.parse(
      (await runReview(['scope', '--task', 't1', '--cwd', repo, '--base', c1, '--level', 'high'])).stdout,
    );
    expect(forced).toMatchObject({ level: 'high', model: 'opus' });
  });

  it.skipIf(!HAS_GIT)('prints an empty scope when nothing changed (the skill stops)', async () => {
    const { repo, commit, write } = makeRepo();
    write('a.txt', 'one\n');
    commit('2026-01-01T10:00:00Z', 'first');
    routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, task({ createdAt: '2026-02-01T00:00:00.000Z' })];
    routes['GET /api/tasks/t1/activity?limit=200'] = () => [200, []];
    const r = await runReview(['scope', '--task', 't1', '--cwd', repo]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.stat).toEqual({ files: 0, insertions: 0, deletions: 0, lines: 0 });
    expect(out.files).toEqual([]);
    expect(out.untracked).toEqual([]);
  });

  it.skipIf(!HAS_GIT)(
    'exit 1 for a bad --base or a bad --level, outside a repository, and without --task',
    async () => {
      const { repo, commit, write } = makeRepo();
      write('a.txt', 'one\n');
      commit('2026-01-01T10:00:00Z', 'first');
      routes['GET /api/tasks/t1?activityLimit=0'] = () => [200, task()];
      routes['GET /api/tasks/t1/activity?limit=200'] = () => [200, []];
      expect((await runReview(['scope', '--task', 't1', '--cwd', repo, '--base', 'no-such-ref'])).code).toBe(1);
      expect((await runReview(['scope', '--task', 't1', '--cwd', repo, '--level', 'extreme'])).code).toBe(1);
      const plain = join(dir, 'plain');
      mkdirSync(plain);
      const outside = await runReview(['scope', '--task', 't1', '--cwd', plain]);
      expect(outside.code).toBe(1);
      expect(outside.stderr).toContain('not inside a git repository');
      expect((await runReview(['scope', '--cwd', repo])).code).toBe(1);
    },
  );

  it.skipIf(!HAS_GIT)('exit 2 when the task is unknown (404)', async () => {
    const { repo, commit, write } = makeRepo();
    write('a.txt', 'one\n');
    commit('2026-01-01T10:00:00Z', 'first');
    const r = await runReview(['scope', '--task', 'nope', '--cwd', repo]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('HTTP 404');
  });
});

describe('awm-review.mjs usage', () => {
  it('exit 1 without a subcommand or with an unknown one (nothing requested)', async () => {
    const none = await runReview([]);
    expect(none.code).toBe(1);
    expect(none.stderr).toContain('usage: node awm-review.mjs');
    const unknown = await runReview(['nope', '--task', 't1']);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('unknown subcommand nope');
    expect(requests).toHaveLength(0);
  });
});

describe('awm-review skill', () => {
  const text = readFileSync(join(PLUGIN, 'skills', 'awm-review', 'SKILL.md'), 'utf8');

  it('has the frontmatter, LF endings and the trigger phrases', () => {
    expect(text).toMatch(/^---\nname: awm-review\ndescription: This skill should be used when .+\n---\n/);
    expect(text).not.toContain('\r');
    for (const phrase of ['awm review', 'review this task', 'code review the task', 'review my changes on the board']) {
      expect(text).toContain(`"${phrase}"`);
    }
  });

  it('the reviewer agent passes a temp file and only offers quoted stdin fallbacks', () => {
    const agent = readFileSync(join(PLUGIN, 'agents', 'reviewer.md'), 'utf8');
    expect(agent).toContain('--findings "<file>"');
    expect(agent).toContain("<<'EOF'");
    expect(agent).toContain("@'");
    expect(agent).toContain('UTF8Encoding $false');
    expect(agent).not.toMatch(/--findings -\n/);
  });

  it('documents the arguments, the script location rule, the subagent hand-off and the fix loop; no protocol number', () => {
    expect(text).toContain('[--base <ref>] [--level low|medium|high] [--focus security|correctness|any]');
    expect(text).toContain('Commit your work first');
    expect(text).toContain('reviewGate');
    expect(text).toContain('run the review again to record a passing verdict');
    expect(text).toContain('awm-doc.mjs');
    expect(text).toContain('awm-review.mjs');
    expect(text).toContain('scope');
    expect(text).toContain('apply');
    expect(text).toContain('existingReview');
    expect(text).toContain('diffCommand');
    expect(text).toContain('scenario');
    expect(text).toContain('confirmed');
    expect(text).toContain('update_subtask');
    expect(text).toContain('review:');
    expect(text).not.toMatch(/protocolVersion|protocol (v|version )?\d/i);
  });
});
