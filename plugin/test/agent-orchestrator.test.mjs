// plugin/agents/orchestrator.md: the awm:orchestrator subagent (frontmatter and the task-orchestration protocol it carries).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const text = readFileSync(join(PLUGIN, 'agents', 'orchestrator.md'), 'utf8');
const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
const front = Object.fromEntries(
  (m?.[1] ?? '').split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]),
);

describe('agents/orchestrator.md', () => {
  it('has the frontmatter: name, description, model sonnet; inherits all tools', () => {
    expect(m).not.toBeNull();
    expect(text).not.toContain('\r');
    expect(front.name).toBe('orchestrator');
    expect(front.description.length).toBeGreaterThan(20);
    expect(front.model).toBe('sonnet');
    // It waits more than the default 5 minute cache TTL for its implementers (AWM-837).
    expect(m[1]).toContain('\nexperimental:\n  cacheTtl: 1h');
    for (const key of ['tools', 'isolation', 'hooks', 'mcpServers', 'permissionMode'])
      expect(front).not.toHaveProperty(key);
  });

  it('carries the orchestration protocol', () => {
    const body = m[2];
    for (const s of [
      'AWM-Delegate: task=<taskId> role=implementer',
      'claim_task',
      'get_task',
      'in_progress',
      'update_subtask',
      '<awm> awm-delegate brief --task <taskId> --subtask <subtaskId> --role implementer',
      'awm:implementer',
      "subtask's `model`",
      'different files',
      'no Agent tool',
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
      'awm-review skill',
      'related to the files changed',
      'one-paragraph report',
      'every 10 minutes',
      '`timeout: 600000`',
      'one heartbeat per retry',
      'One `add_note` per merge cycle at most',
      'only AFTER you hold the lease',
      'merge-deploy',
      'acquire --agent',
    ]) {
      expect(body, s).toContain(s);
    }
    expect(body).not.toMatch(/protocolVersion \d|protocol (v|version )\d/i);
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
