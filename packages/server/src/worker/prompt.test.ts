import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseWorkerOptions } from './options.js';
import {
  buildPrompt,
  buildSystemPrompt,
  claudeArgs,
  installedPluginDir,
  loadOrchestratorBody,
  stripFrontmatter,
  workerRules,
} from './prompt.js';

const opts = (flags = {}) => parseWorkerOptions(flags, null, {}, path.resolve('/repo'));
const AGENT_MD = '---\nname: orchestrator\nmodel: opus\n---\n\nYou are the orchestrator.\n';

describe('prompt', () => {
  it('stripFrontmatter drops the leading block only', () => {
    expect(stripFrontmatter(AGENT_MD)).toBe('You are the orchestrator.');
    expect(stripFrontmatter('no frontmatter\n---\nx')).toBe('no frontmatter\n---\nx');
  });

  it('buildPrompt: an orphan pick starts with the recovery skill, other prompts are unchanged', () => {
    const base = { task: { id: 't1', title: 'X' }, attempt: 1, maxAttempts: 2 };
    const plain = buildPrompt(base);
    const rec = buildPrompt({ ...base, recover: true });
    expect(plain).not.toContain('awm-resume');
    expect(rec).toContain('/awm:awm-resume --recover');
    expect(buildPrompt({ ...base, recover: false })).toBe(plain);
  });

  it('buildPrompt: delegate line, title, attempt, the previous error from attempt 2', () => {
    const first = buildPrompt({
      task: { id: 'T1', title: 'Fix it', key: 'AWM-3' },
      attempt: 1,
      maxAttempts: 3,
      previousError: 'ignored',
    });
    expect(first.split('\n')[0]).toBe('AWM-Delegate: task=T1 role=implementer');
    expect(first).toContain('Task AWM-3: Fix it');
    expect(first).toContain('Attempt 1 of 3');
    expect(first).not.toContain('ignored');
    const second = buildPrompt({
      task: { id: 'T1', title: 'Fix it' },
      attempt: 2,
      maxAttempts: 3,
      previousError: 'step timeout',
    });
    expect(second).toContain('The previous attempt failed with:\nstep timeout');
  });

  it('worker rules: never merge / deploy, push + PR with [awm:<id>], in_review; --pr none skips the PR', () => {
    const rules = workerRules({ taskId: 'T1', branch: 'awm/T1', worktree: '/w', base: 'main', pr: 'github' });
    expect(rules).toMatch(/Never merge a pull request and never deploy/);
    expect(rules).toContain('git push -u origin awm/T1');
    expect(rules).toContain('gh pr create --base main');
    expect(rules).toContain('[awm:T1]');
    expect(rules).toMatch(/do not `release_task`/);
    expect(rules).toMatch(/ask_human.*wait_for_answer/);
    const none = workerRules({ taskId: 'T1', branch: 'awm/T1', worktree: '/w', base: 'main', pr: 'none' });
    expect(none).not.toContain('gh pr create');
    expect(
      buildSystemPrompt({
        orchestrator: 'ORCH',
        taskId: 'T1',
        branch: 'b',
        worktree: '/w',
        base: 'main',
        pr: 'github',
      }),
    ).toMatch(/^ORCH\n\n# AWM worker rules/);
    expect(
      buildSystemPrompt({ orchestrator: null, taskId: 'T1', branch: 'b', worktree: '/w', base: 'main', pr: 'github' }),
    ).toMatch(/^# AWM worker rules/);
  });

  it('loadOrchestratorBody: --plugin-dir first, else the installed plugin, else null', () => {
    const files: Record<string, string> = {
      [path.join('/pd', 'agents', 'orchestrator.md')]: AGENT_MD,
      [path.join('/inst', 'agents', 'orchestrator.md')]: '---\na: b\n---\nInstalled body',
      [path.join('/home/u', '.claude', 'plugins', 'installed_plugins.json')]: JSON.stringify({
        plugins: { 'awm@awm': [{ installPath: '/inst' }] },
      }),
    };
    const deps = {
      fs: { exists: (p: string) => p in files, readText: (p: string) => files[p] ?? null },
      env: {},
      homedir: '/home/u',
    };
    expect(loadOrchestratorBody({ pluginDir: '/pd' }, deps)).toBe('You are the orchestrator.');
    expect(loadOrchestratorBody({ pluginDir: undefined }, deps)).toBe('Installed body');
    expect(loadOrchestratorBody({ pluginDir: undefined }, { ...deps, homedir: '/nobody' })).toBeNull();
    expect(installedPluginDir('not json')).toBeNull();
  });

  it('claudeArgs: stream-json, session id or resume, permission mode, tools, turns, optional flags, system prompt', () => {
    const base = claudeArgs(opts(), { prompt: 'P', system: 'S', sessionId: 'sid', resume: false });
    expect(base).toEqual([
      '-p',
      'P',
      '--output-format',
      'stream-json',
      '--verbose',
      '--session-id',
      'sid',
      '--permission-mode',
      'auto',
      '--disallowedTools',
      'Bash(gh pr merge:*)',
      'Bash(node scripts/deploy.mjs:*)',
      '--max-turns',
      '200',
      '--append-system-prompt',
      'S',
    ]);
    const full = claudeArgs(
      opts({
        allowedTools: 'Read,Edit',
        model: 'opus',
        pluginDir: '/pd',
        maxBudgetUsd: '5',
        permissionMode: 'acceptEdits',
        maxTurns: '50',
      }),
      { prompt: 'P', system: 'S', sessionId: 'sid', resume: true },
    );
    expect(full.slice(5, 7)).toEqual(['--resume', 'sid']);
    expect(full).toContain('acceptEdits');
    expect(full.slice(full.indexOf('--allowedTools'), full.indexOf('--allowedTools') + 3)).toEqual([
      '--allowedTools',
      'Read',
      'Edit',
    ]);
    expect(full.slice(full.indexOf('--model'), full.indexOf('--model') + 2)).toEqual(['--model', 'opus']);
    expect(full.slice(full.indexOf('--plugin-dir'), full.indexOf('--plugin-dir') + 2)).toEqual([
      '--plugin-dir',
      path.resolve('/pd'),
    ]);
    expect(full.slice(full.indexOf('--max-budget-usd'), full.indexOf('--max-budget-usd') + 2)).toEqual([
      '--max-budget-usd',
      '5',
    ]);
    expect(full.at(-2)).toBe('--append-system-prompt');
  });
});
