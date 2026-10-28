/**
 * The prompt, system prompt and command line of a worker's headless Claude session (task plan.md §3, §7).
 *
 * - prompt: the `AWM-Delegate` line, the task title, the attempt and (attempt > 1) the previous attempt's error;
 * - system prompt (`--append-system-prompt`): the body of the plugin's `agents/orchestrator.md` (the session is the
 *   task's orchestrator) followed by the worker rules, which override the repo's CLAUDE.md "finishing" rules: a
 *   worker stops at `in_review` and never merges or deploys.
 */
import path from 'node:path';
import type { TaskDetail } from '@awm/shared';
import { installedPluginsPath } from './preflight.js';
import type { WorkerDeps, WorkerOptions } from './types.js';

/** The orchestrator agent definition inside the plugin directory. */
export const ORCHESTRATOR_FILE = path.join('agents', 'orchestrator.md');

/** Markdown without its leading `---` frontmatter block. */
export function stripFrontmatter(text: string): string {
  const m = /^﻿?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return (m ? text.slice(m[0].length) : text).trim();
}

/** Install path of `awm@awm` from Claude Code's plugin registry, else null. */
export function installedPluginDir(registryText: string | null): string | null {
  if (!registryText) return null;
  try {
    const parsed = JSON.parse(registryText) as { plugins?: Record<string, unknown> };
    const entry = parsed.plugins?.['awm@awm'];
    const first = (Array.isArray(entry) ? entry[0] : entry) as { installPath?: unknown } | undefined;
    return typeof first?.installPath === 'string' && first.installPath ? first.installPath : null;
  } catch {
    return null;
  }
}

/** The orchestrator body (frontmatter stripped) from `--plugin-dir`, else the installed plugin; null when not found. */
export function loadOrchestratorBody(
  opts: Pick<WorkerOptions, 'pluginDir'>,
  deps: Pick<WorkerDeps, 'fs' | 'env' | 'homedir'>,
): string | null {
  const dir = opts.pluginDir ?? installedPluginDir(deps.fs.readText(installedPluginsPath(deps.env, deps.homedir)));
  if (!dir) return null;
  const text = deps.fs.readText(path.join(dir, ORCHESTRATOR_FILE));
  return text ? stripFrontmatter(text) : null;
}

export interface PromptInput {
  task: Pick<TaskDetail, 'id' | 'title'> & { key?: string | null };
  attempt: number;
  maxAttempts: number;
  /** The previous attempt's error (attempt > 1). */
  previousError?: string | null;
  /** The task was taken over from a stale agent (orphan pick): start with the recovery skill. */
  recover?: boolean;
}

export function buildPrompt({ task, attempt, maxAttempts, previousError, recover }: PromptInput): string {
  const lines = [
    `AWM-Delegate: task=${task.id} role=implementer`,
    '',
    `Task${task.key ? ` ${task.key}` : ''}: ${task.title}`,
    `Attempt ${attempt} of ${maxAttempts} by an awm worker (headless).`,
  ];
  if (attempt > 1 && previousError) {
    lines.push(
      '',
      'The previous attempt failed with:',
      previousError.trim().slice(0, 1500),
      'Avoid repeating that failure.',
    );
  }
  if (recover) {
    lines.push(
      '',
      'This task was taken over from a stale agent. Start with `/awm:awm-resume --recover` (commit any uncommitted work of the previous agent, then rebuild the context), and continue the existing plan instead of starting from scratch.',
    );
  }
  lines.push('', 'Read the task with get_task, then work through its plan as the system prompt describes.');
  return lines.join('\n');
}

export interface SystemPromptInput {
  /** The orchestrator body; null = not found (the worker rules still apply). */
  orchestrator: string | null;
  taskId: string;
  branch: string;
  worktree: string;
  base: string;
  pr: WorkerOptions['pr'];
}

/** The worker rules appended after the orchestrator body. */
export function workerRules({ taskId, branch, worktree, base, pr }: Omit<SystemPromptInput, 'orchestrator'>): string {
  const finish =
    pr === 'none'
      ? [
          `- Finish: run the related tests, commit, \`git push -u origin ${branch}\` (no pull request in this setup), then \`update_task\` status "in_review" with \`summary\` {changed, files, remaining} and \`dodConfirmed\`.`,
        ]
      : [
          `- Finish: run the related tests, commit, \`git push -u origin ${branch}\`, then \`gh pr create --base ${base}\` with \`[awm:${taskId}]\` in the title, then \`update_task\` status "in_review" with \`summary\` {changed, files, remaining} and \`dodConfirmed\`.`,
        ];
  return [
    '# AWM worker rules (these override the repository CLAUDE.md where they differ)',
    '',
    'You run headless, started by `awm worker` on an approved task. Nobody reads your terminal output: report only on the AWM board (subtask statuses, notes, questions, the handoff).',
    '',
    `- Workspace: the git worktree \`${worktree}\` on branch \`${branch}\` (from \`origin/${base}\`). Work and commit only there; never touch the main checkout or other branches.`,
    '- You already hold the task: the worker claimed it for your agent. `claim_task` is a no-op; do not `release_task`.',
    ...finish,
    '- Never merge a pull request and never deploy, whatever the repository CLAUDE.md "Finishing a task" section says: a worker stops at in_review and a human merges.',
    '- If the push gate denies a push, fix what it found and push again.',
    '- Questions you cannot decide: `ask_human` on the task, then `wait_for_answer`. If the wait times out, end your turn: the worker resumes this session once the human answers.',
    '- If you are stuck, `add_note` on the task saying why, then end your turn.',
  ].join('\n');
}

export function buildSystemPrompt(input: SystemPromptInput): string {
  const rules = workerRules(input);
  return input.orchestrator ? `${input.orchestrator.trim()}\n\n${rules}` : rules;
}

export interface ClaudeInvocation {
  /** The `-p` text. */
  prompt: string;
  system: string;
  sessionId: string;
  /** Continue the existing session (`--resume <sessionId>`) instead of starting it (`--session-id <sessionId>`). */
  resume: boolean;
}

/** Arguments of `claude` for one invocation (task plan.md §3). */
export function claudeArgs(opts: WorkerOptions, inv: ClaudeInvocation): string[] {
  const args = ['-p', inv.prompt, '--output-format', 'stream-json', '--verbose'];
  args.push(inv.resume ? '--resume' : '--session-id', inv.sessionId);
  args.push('--permission-mode', opts.permissionMode);
  if (opts.allowedTools.length) args.push('--allowedTools', ...opts.allowedTools);
  if (opts.disallowedTools.length) args.push('--disallowedTools', ...opts.disallowedTools);
  args.push('--max-turns', String(opts.maxTurns));
  if (opts.model) args.push('--model', opts.model);
  if (opts.pluginDir) args.push('--plugin-dir', opts.pluginDir);
  if (opts.maxBudgetUsd !== undefined) args.push('--max-budget-usd', String(opts.maxBudgetUsd));
  args.push('--append-system-prompt', inv.system);
  return args;
}
