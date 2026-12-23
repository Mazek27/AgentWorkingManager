#!/usr/bin/env node
// Helper of the /awm:awm-review skill.
//   scope: the review scope of a task (git diff since the claim, level, existing review subtasks). Read-only.
//   apply: files the reviewer's findings as `review:` subtasks (plus scenario notes and one summary note) on the task, then
//          computes the verdict and records it on the task (POST /api/tasks/:id/review-record; failure is not fatal).
// Exit 0 = done (one JSON line on stdout), 1 = bad usage or input (nothing sent), 2 = server, network or git error.
// Dependency-free Node >= 20 ESM; shares the REST helpers (base URL, token, agent header) with the hooks.
import { readFileSync } from 'node:fs';
import { headSha, isDirty } from '../hooks/scripts/gates.mjs';
import { agentHeaders, api } from '../hooks/scripts/lib.mjs';
import { fetchProject, fetchTask, fetchTaskActivity, parseArgs, runCli, UsageError } from './lib/cli.mjs';
import { claimTime, diffFiles, hasHead, linkedCommitsOf, repoRoot, resolveBase } from './lib/git.mjs';
import {
  computeVerdict,
  LEVELS,
  levelFor,
  othersNote,
  parseReviewTitle,
  planApply,
  REVIEW_MODELS,
  scenarioNote,
  validateFindings,
} from './lib/review.mjs';

const USAGE = [
  'usage: node awm-review.mjs scope --task <taskId> [--base <ref>] [--level low|medium|high] [--focus security|correctness|any] [--cwd <dir>] [--awm-url <url>]',
  '       node awm-review.mjs apply --task <taskId> --agent <agentId> --findings <file|-> [--level <l>] [--base-sha <sha>] [--focus <f>] [--model haiku|sonnet|opus|fable] [--cwd <dir>] [--awm-url <url>]',
].join('\n');

/** AddSubtasksInput allows at most 100 titles per request. */
const TITLES_PER_REQUEST = 100;
const FOCUSES = ['security', 'correctness', 'any'];

function checkFocus(focus) {
  if (focus !== undefined && !FOCUSES.includes(focus))
    throw new UsageError(`--focus must be one of ${FOCUSES.join(', ')}`);
}

/**
 * `project.gates.review` as the scope reports it, or null (no project, no gates, no review key). Throws for an enabled
 * gate that forces a model unknown to this plugin: ignoring it would review on a weaker model than the gate asks for.
 */
function reviewGateOf(project) {
  const r = project?.gates?.review;
  if (!r || typeof r !== 'object') return null;
  if (r.enabled === true && r.model != null && !REVIEW_MODELS.includes(r.model))
    throw new Error(
      `the project's review gate forces model ${r.model}, which this plugin does not know (${REVIEW_MODELS.join(', ')}); update the awm plugin`,
    );
  return {
    enabled: r.enabled === true,
    focus: FOCUSES.includes(r.focus) ? r.focus : 'any',
    model: REVIEW_MODELS.includes(r.model) ? r.model : null,
    maxFindingsSeverity: ['none', 'low', 'medium', 'high'].includes(r.maxFindingsSeverity)
      ? r.maxFindingsSeverity
      : 'low',
  };
}

/** The project of a task, or null when it cannot be read (the review gate then counts as absent). */
async function projectOf(task) {
  if (!task?.projectId) return null;
  try {
    return await fetchProject(task.projectId);
  } catch {
    return null;
  }
}

function checkLevel(level) {
  if (level !== undefined && !Object.hasOwn(LEVELS, level))
    throw new UsageError(`--level must be one of ${Object.keys(LEVELS).join(', ')}`);
}

/** Titles of the task's existing `review:` subtasks (any status), in board order. */
const existingReviewTitles = (task) =>
  (task.subtasks ?? []).filter((s) => !s.deletedAt && parseReviewTitle(s.title)).map((s) => s.title);

async function scope(argv) {
  const args = parseArgs(argv, { values: ['task', 'base', 'level', 'focus', 'cwd', 'awm-url'] });
  if (!args.task) throw new UsageError('--task is required');
  if (args._.length > 0) throw new UsageError(`unexpected argument ${args._[0]}`);
  checkLevel(args.level);
  checkFocus(args.focus);
  if (args['awm-url']) process.env.AWM_URL = args['awm-url'];
  const cwd = args.cwd || process.cwd();
  const top = repoRoot(cwd);
  if (!top) throw new UsageError('not inside a git repository');

  const task = await fetchTask(args.task);
  const activity = await fetchTaskActivity(args.task);
  const head = hasHead(top);
  const base = resolveBase({
    cwd: top,
    argBase: args.base,
    since: claimTime(task, activity),
    linkedCommits: linkedCommitsOf(task),
    head,
  });
  const diff = diffFiles(top, base.sha, { top });
  const lines = diff.insertions + diff.deletions;
  const levelPick = levelFor(lines, args.level);
  const reviewGate = reviewGateOf(await projectOf(task));
  const gateOn = reviewGate?.enabled === true;
  // an enabled gate with a model forces it over the level's; --focus overrides the gate's focus
  const model = gateOn && reviewGate.model ? reviewGate.model : levelPick.model;
  const { level } = levelPick;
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
    focus: args.focus ?? (gateOn ? reviewGate.focus : 'any'),
    reviewGate,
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

/**
 * Computes the verdict and records it on the task (never throws: the findings are already filed). Returns
 * `{ verdict, counts, maxSeverity, recorded, recordError? }`. The record needs a git repository (HEAD and the dirty flag);
 * an old server (404/405) or any network error gives `recorded: false` with the reason.
 */
async function recordReview({ args, top, gate, valid, filed, post }) {
  const { verdict, counts, maxSeverity } = computeVerdict(valid, gate?.maxFindingsSeverity ?? 'low', filed);
  const out = { verdict, counts, maxSeverity };
  if (!top) return { ...out, recorded: false, recordError: 'not inside a git repository' };
  try {
    const sha = headSha(top);
    const dirty = isDirty(top);
    let level = args.level;
    if (!level) {
      try {
        const diff = args['base-sha'] ? diffFiles(top, args['base-sha'], { top }) : null;
        level = diff ? levelFor(diff.insertions + diff.deletions).level : 'medium';
      } catch {
        level = 'medium';
      }
    }
    // the model that ran (--model), else the level's default: never null
    const model = args.model ?? LEVELS[level].model;
    const focus = args.focus ?? (gate?.enabled ? gate.focus : 'any');
    await post('/review-record', { sha, dirty, verdict, focus, model, level, counts, maxSeverity });
    return { ...out, recorded: true };
  } catch (err) {
    return { ...out, recorded: false, recordError: err.message };
  }
}

async function apply(argv) {
  const args = parseArgs(argv, {
    values: ['task', 'agent', 'findings', 'level', 'base-sha', 'focus', 'model', 'cwd', 'awm-url'],
  });
  if (!args.task) throw new UsageError('--task is required');
  if (args._.length > 0) throw new UsageError(`unexpected argument ${args._[0]}`);
  const agentId = args.agent || process.env.AWM_AGENT_ID;
  if (!agentId) throw new UsageError('--agent is required (or set AWM_AGENT_ID)');
  if (!args.findings) throw new UsageError('--findings <file|-> is required');
  checkLevel(args.level);
  checkFocus(args.focus);
  if (args.model !== undefined && !REVIEW_MODELS.includes(args.model))
    throw new UsageError(`--model must be one of ${REVIEW_MODELS.join(', ')}`);
  const baseSha = args['base-sha'];
  if (baseSha !== undefined && !/^[0-9a-f]{4,64}$/i.test(baseSha))
    throw new UsageError('--base-sha must be a commit sha');
  if (args['awm-url']) process.env.AWM_URL = args['awm-url'];

  const { valid, invalid } = validateFindings(await readFindings(args.findings));
  if (valid.length === 0 && invalid.length > 0) {
    const detail = invalid.map((i) => (i.index >= 0 ? `finding ${i.index}: ${i.error}` : i.error)).join('; ');
    throw new UsageError(`no valid findings (${detail})`);
  }

  const headers = agentHeaders(agentId);
  const taskPath = `/api/tasks/${encodeURIComponent(args.task)}`;
  const post = (path, body) => api(taskPath + path, { method: 'POST', body, headers, timeoutMs: 10000 });

  const task = await fetchTask(args.task);
  const plan = planApply(valid, task.subtasks);
  // Read the gate before the first write: an unknown gate model fails the run with nothing filed.
  const top = repoRoot(args.cwd || process.cwd());
  const gate = top ? reviewGateOf(await projectOf(task)) : null;
  // --model is what actually ran; never fill it in from the gate, or the push gate compares the gate with itself
  if (gate?.enabled && gate.model && args.model !== gate.model)
    throw new UsageError(
      `the project's review gate forces model ${gate.model}: run the reviewer on it and pass --model ${gate.model}`,
    );

  const created = [];
  const notesPosted = []; // subtask ids that got a scenario note, plus 'task' for the aggregated note
  try {
    for (let i = 0; i < plan.create.length; i += TITLES_PER_REQUEST) {
      const chunk = plan.create.slice(i, i + TITLES_PER_REQUEST);
      const subtasks = await post('/subtasks', { titles: chunk.map((c) => c.title) });
      if (!Array.isArray(subtasks) || subtasks.length !== chunk.length)
        throw new Error('the server returned an unexpected list of subtasks');
      chunk.forEach((c, j) => created.push({ subtaskId: subtasks[j].id, title: c.title, finding: c.finding }));
    }
    for (const c of created) {
      const text = scenarioNote(c.finding);
      if (!text) continue;
      await post('/notes', { text, subtaskId: c.subtaskId });
      notesPosted.push(c.subtaskId);
    }
    // a duplicate of a review subtask that has no notes yet: give it the scenario (an earlier run may have failed before)
    for (const a of plan.attach) {
      await post('/notes', { text: a.text, subtaskId: a.subtaskId });
      notesPosted.push(a.subtaskId);
    }

    const note = othersNote({
      level: args.level,
      baseSha,
      others: plan.others,
      createdCount: created.length,
      skippedCount: plan.skipped.length,
    });
    if (note) {
      await post('/notes', { text: note });
      notesPosted.push('task');
    }

    const review = await recordReview({ args, top, gate, valid, filed: created.length, post });
    return {
      created: created.map(({ subtaskId, title }) => ({ subtaskId, title })),
      skipped: plan.skipped,
      attached: plan.attach.map((a) => a.subtaskId),
      invalid,
      noteAdded: note !== '',
      ...review,
    };
  } catch (err) {
    // Something was already written: tell the caller what, so it can finish by hand (a re-run skips the filed findings).
    if (created.length > 0 || notesPosted.length > 0) {
      const state = {
        partialFailure: true,
        error: err.message,
        created: created.map(({ subtaskId, title }) => ({ subtaskId, title })),
        notesPosted,
      };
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
