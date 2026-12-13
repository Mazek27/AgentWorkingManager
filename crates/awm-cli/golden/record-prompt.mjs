// Records the output of the Node worker prompt builders (packages/server/src/worker/prompt.ts) for the Rust port
// (crates/awm-cli/src/commands/worker/prompt.rs): `node --import ./crates/awm-cli/golden/register-ts.mjs crates/awm-cli/golden/record-prompt.mjs`.
// Never edit prompt.json by hand, never re-record it to make the Rust side pass.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { buildPrompt, buildSystemPrompt, claudeArgs, installedPluginDir, stripFrontmatter, workerRules } = await import(
  join(here, '../../../packages/server/src/worker/prompt.ts')
);

const frontmatter = [
  '---\nname: orchestrator\nmodel: opus\n---\n\nYou are the orchestrator.\n',
  '﻿---\r\na: b\r\n---\r\nBOM and CRLF body  \r\n',
  'no frontmatter\n---\nx',
  '---\nunterminated\n',
  '---\n---\nempty block',
  '---\na: b\n---   \nspaces after fence',
  '---\na: b\n----\nnot a fence\n---\nreal body',
  '---\na: b\n---',
  '  \n---\na\n---\nleading blank',
  '---\nx\n---\n\n\n  padded \n\n',
].map((text) => ({ text, expected: stripFrontmatter(text) }));

const long = `${'é'.repeat(1000)}${'x'.repeat(600)}`;
const prompts = [
  { task: { id: 't1', title: 'X' }, attempt: 1, maxAttempts: 2 },
  { task: { id: 'T1', title: 'Fix it', key: 'AWM-3' }, attempt: 1, maxAttempts: 3, previousError: 'ignored' },
  { task: { id: 'T1', title: 'Fix it', key: null }, attempt: 2, maxAttempts: 3, previousError: '  step timeout \n' },
  { task: { id: 'T1', title: 'Fix it', key: 'AWM-3' }, attempt: 3, maxAttempts: 3, previousError: long, recover: true },
  { task: { id: 'T1', title: 'Fix it' }, attempt: 2, maxAttempts: 3, previousError: '   ' },
  { task: { id: 'T1', title: 'Fix it' }, attempt: 2, maxAttempts: 3, previousError: null, recover: false },
  { task: { id: 'T1', title: 'Fix it' }, attempt: 1, maxAttempts: 1, recover: true },
].map((input) => ({ input, expected: buildPrompt(input) }));

const rulesIn = [
  { taskId: 'T1', branch: 'awm/T1', worktree: '/w', base: 'main', pr: 'github' },
  { taskId: 'T1', branch: 'awm/T1', worktree: '/w', base: 'main', pr: 'none' },
  { taskId: 'x9', branch: 'feat/x', worktree: '/a b/c', base: 'develop', pr: 'github' },
];
const rules = rulesIn.map((input) => ({ input, expected: workerRules(input) }));
const system = [
  ...rulesIn.flatMap((r) => [null, '  ORCH body \n\n', ''].map((orchestrator) => ({ ...r, orchestrator }))),
].map((input) => ({ input, expected: buildSystemPrompt(input) }));

const opt = (o = {}) => ({
  permissionMode: 'auto',
  allowedTools: [],
  disallowedTools: ['Bash(gh pr merge:*)', 'Bash(node scripts/deploy.mjs:*)'],
  maxTurns: 200,
  ...o,
});
const args = [
  [opt(), { prompt: 'P', system: 'S', sessionId: 'sid', resume: false }],
  [
    opt({
      allowedTools: ['Read', 'Edit'],
      model: 'opus',
      pluginDir: '/pd',
      maxBudgetUsd: 5,
      permissionMode: 'acceptEdits',
      maxTurns: 50,
    }),
    { prompt: 'P', system: 'S', sessionId: 'sid', resume: true },
  ],
  [
    opt({ maxBudgetUsd: 0.5, disallowedTools: [], model: 'sonnet' }),
    { prompt: 'a\nb', system: '', sessionId: 's', resume: true },
  ],
  [opt({ maxBudgetUsd: 0 }), { prompt: 'P', system: 'S', sessionId: 'sid', resume: false }],
].map(([options, inv]) => ({ options, inv, expected: claudeArgs(options, inv) }));

const registries = [
  null,
  '',
  'not json',
  '{}',
  JSON.stringify({ plugins: { 'awm@awm': [{ installPath: '/inst' }] } }),
  JSON.stringify({ plugins: { 'awm@awm': { installPath: '/obj' } } }),
  JSON.stringify({ plugins: { 'awm@awm': [{ installPath: '' }] } }),
  JSON.stringify({ plugins: { 'awm@awm': [{ installPath: 5 }] } }),
  JSON.stringify({ plugins: { 'awm@awm': [] } }),
  JSON.stringify({ plugins: { other: [{ installPath: '/x' }] } }),
].map((text) => ({ text, expected: installedPluginDir(text) }));

writeFileSync(
  join(here, 'prompt.json'),
  `${JSON.stringify({ frontmatter, prompts, rules, system, args, registries }, null, 2)}\n`,
);
