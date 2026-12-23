// plugin/agents/implementer.md: the awm:implementer subagent (frontmatter and the protocol it carries).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const text = readFileSync(join(PLUGIN, 'agents', 'implementer.md'), 'utf8');
const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
const front = Object.fromEntries(
  (m?.[1] ?? '').split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]),
);

describe('agents/implementer.md', () => {
  it('has the frontmatter: name, description, model sonnet; inherits all tools', () => {
    expect(m).not.toBeNull();
    expect(text).not.toContain('\r');
    expect(front.name).toBe('implementer');
    expect(front.description.length).toBeGreaterThan(20);
    expect(front.model).toBe('sonnet');
    for (const key of ['tools', 'isolation', 'hooks', 'mcpServers', 'permissionMode'])
      expect(front).not.toHaveProperty(key);
  });

  it('carries the delegated-task protocol', () => {
    const body = m[2];
    for (const s of [
      'AWM-Delegate:',
      'claim_task',
      'in_progress',
      'update_subtask',
      'add_links',
      'ask_human',
      'wait_for_answer',
      'about 5 minutes at most',
      'end your run with the question and its questionId',
      '`cancel_question` only with a `reason` naming the decision',
      'update_task',
      'summary',
      'dodConfirmed',
      'release_task',
      'related to the files you changed',
      'one-paragraph report',
    ]) {
      expect(body, s).toContain(s);
    }
  });

  it('carries the tool loading, worktree and waiting rules', () => {
    for (const s of [
      'ONE ToolSearch',
      'select:Monitor',
      'no heredocs',
      'do not `cd`',
      'completion notice',
      '`pgrep -f`',
    ])
      expect(text, s).toContain(s);
  });
});
