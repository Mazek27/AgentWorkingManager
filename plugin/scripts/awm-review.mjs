#!/usr/bin/env node
// Helper of the /awm:awm-review skill.
//   scope: the review scope of a task (git diff since the claim, level, existing review subtasks). Read-only.
//   apply: files the reviewer's findings as `review:` subtasks (plus scenario notes and one summary note) on the task.
// Exit 0 = done (one JSON line on stdout), 1 = bad usage or input (nothing sent), 2 = server, network or git error.
// Dependency-free Node >= 20 ESM; shares the REST helpers (base URL, token, agent header) with the hooks.
import { readFileSync } from 'node:fs';
import { agentHeaders, api } from '../hooks/scripts/lib.mjs';
import { UsageError, fetchTask, fetchTaskActivity, parseArgs, runCli } from './lib/cli.mjs';
import { claimTime, diffFiles, hasHead, linkedCommitsOf, repoRoot, resolveBase } from './lib/git.mjs';
import { LEVELS, levelFor, othersNote, parseReviewTitle, planApply, validateFindings } from './lib/review.mjs';

const USAGE = [
  'usage: node awm-review.mjs scope --task <taskId> [--base <ref>] [--level low|medium|high] [--cwd <dir>] [--awm-url <url>]',
  '       node awm-review.mjs apply --task <taskId> --agent <agentId> --findings <file|-> [--level <l>] [--base-sha <sha>] [--awm-url <url>]',
].join('\n');

/** AddSubtasksInput allows at most 100 titles per request. */
const TITLES_PER_REQUEST = 100;

function checkLevel(level) {
  if (level !== undefined && !Object.hasOwn(LEVELS, level)) throw new UsageError(`--level must be one of ${Object.keys(LEVELS).join(', ')}`);
}

/** Titles of the task's existing `review:` subtasks (any status), in board order. */
const existingReviewTitles = (task) =>
  (task.subtasks ?? []).filter((s) => !s.deletedAt && parseReviewTitle(s.title)).map((s) => s.title);

async function scope(argv) {
  const args = parseArgs(argv, { values: ['task', 'base', 'level', 'cwd', 'awm-url'] });
  if (!args.task) throw new UsageError('--task is required');
  if (args._.length > 0) throw new UsageError(`unexpected argument ${args._[0]}`);
  checkLevel(args.level);
  if (args['awm-url']) process.env.AWM_URL = args['awm-url'];
  const cwd = args.cwd || process.cwd();
  const top = repoRoot(cwd);
  if (!top) throw new UsageError('not inside a git repository');

  const task = await fetchTask(args.task);
  const activity = await fetchTaskActivity(args.task);
  const head = hasHead(top);
  const base = resolveBase({ cwd: top, argBase: args.base, since: claimTime(task, activity), linkedCommits: linkedCommitsOf(task), head });
  const diff = diffFiles(top, base.sha, { top });
  const lines = diff.insertions + diff.deletions;
  const { level, model } = levelFor(lines, args.level);
  return {
    taskId: task.id ?? args.task,
    title: task.title,
    base,
    diffCommand: `git diff ${base.sha}`,
    files: diff.files.map((f) => ({ path: f.path, insertions: f.insertions, deletions: f.deletions })),
    untracked: diff.untracked,
    stat: { files: diff.files.length, insertions: diff.insertions, deletions: diff.deletions, lines },
    level,
    model,
    existingReview: existingReviewTitles(task),
  };
}

/** All of stdin as UTF-8 text. */
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** The findings document: stdin for `-`, else a file; all leading BOMs are stripped; unreadable or invalid JSON is a UsageError. */
async function readFindings(source) {
  let text;
  if (source === '-') {
    text = await readStdin();
  } else {
    try {
      text = readFileSync(source, 'utf8');
    } catch (err) {
      throw new UsageError(`cannot read --findings ${source}: ${err.code ?? err.message}`);
    }
  }
  let start = 0;
  while (text.charCodeAt(start) === 0xfeff) start++; // BOM(s): Windows PowerShell 5.1 can pipe two
  try {
    return JSON.parse(text.slice(start));
  } catch {
    throw new UsageError('--findings is not valid JSON');
  }
}

async function apply(argv) {
  const args = parseArgs(argv, { values: ['task', 'agent', 'findings', 'level', 'base-sha', 'awm-url'] });
  if (!args.task) throw new UsageError('--task is required');
  if (args._.length > 0) throw new UsageError(`unexpected argument ${args._[0]}`);
  const agentId = args.agent || process.env.AWM_AGENT_ID;
  if (!agentId) throw new UsageError('--agent is required (or set AWM_AGENT_ID)');
  if (!args.findings) throw new UsageError('--findings <file|-> is required');
  checkLevel(args.level);
  const baseSha = args['base-sha'];
  if (baseSha !== undefined && !/^[0-9a-f]{4,64}$/i.test(baseSha)) throw new UsageError('--base-sha must be a commit sha');
  if (args['awm-url']) process.env.AWM_URL = args['awm-url'];

  const { valid, invalid } = validateFindings(await readFindings(args.findings));
  if (valid.length === 0 && invalid.length > 0) {
    const detail = invalid.map((i) => (i.index >= 0 ? `finding ${i.index}: ${i.error}` : i.error)).join('; ');
    throw new UsageError(`no valid findings (${detail})`);
  }

  const headers = agentHeaders(agentId);
  const taskPath = '/api/tasks/' + encodeURIComponent(args.task);
  const post = (path, body) => api(taskPath + path, { method: 'POST', body, headers, timeoutMs: 10000 });

  const task = await fetchTask(args.task);
  const plan = planApply(valid, task.subtasks);

  const created = [];
  const notesPosted = []; // subtask ids that got a scenario note, plus 'task' for the aggregated note
  try {
    for (let i = 0; i < plan.create.length; i += TITLES_PER_REQUEST) {
      const chunk = plan.create.slice(i, i + TITLES_PER_REQUEST);
      const subtasks = await post('/subtasks', { titles: chunk.map((c) => c.title) });
      if (!Array.isArray(subtasks) || subtasks.length !== chunk.length) throw new Error('the server returned an unexpected list of subtasks');
      chunk.forEach((c, j) => created.push({ subtaskId: subtasks[j].id, title: c.title, finding: c.finding }));
    }
    for (const c of created) {
      if (!c.finding.scenario) continue;
      await post('/notes', { text: c.finding.scenario, subtaskId: c.subtaskId });
      notesPosted.push(c.subtaskId);
    }
    // a duplicate of a review subtask that has no notes yet: give it the scenario (an earlier run may have failed before)
    for (const a of plan.attach) {
      await post('/notes', { text: a.text, subtaskId: a.subtaskId });
      notesPosted.push(a.subtaskId);
    }

    const note = othersNote({ level: args.level, baseSha, others: plan.others, createdCount: created.length, skippedCount: plan.skipped.length });
    if (note) {
      await post('/notes', { text: note });
      notesPosted.push('task');
    }

    return {
      created: created.map(({ subtaskId, title }) => ({ subtaskId, title })),
      skipped: plan.skipped,
      attached: plan.attach.map((a) => a.subtaskId),
      invalid,
      noteAdded: note !== '',
    };
  } catch (err) {
    // Something was already written: tell the caller what, so it can finish by hand (a re-run skips the filed findings).
    if (created.length > 0 || notesPosted.length > 0) {
      const state = { partialFailure: true, error: err.message, created: created.map(({ subtaskId, title }) => ({ subtaskId, title })), notesPosted };
      process.stderr.write(`${JSON.stringify(state)}\n`);
    }
    throw err;
  }
}

async function run(argv) {
  const [sub, ...rest] = argv;
  if (sub === 'scope') return scope(rest);
  if (sub === 'apply') return apply(rest);
  throw new UsageError(sub === undefined ? 'a subcommand is required (scope or apply)' : `unknown subcommand ${sub}`);
}

await runCli('awm-review', USAGE, run);
