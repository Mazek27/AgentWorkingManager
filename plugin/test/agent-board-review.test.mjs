// plugin/agents/board-review.md: frontmatter and prompt contract (the agent is `awm:board-review`).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BOARD_REVIEW_AGENT_TYPE, lightAgentType } from '../hooks/scripts/agent-types.mjs';

const text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'agents', 'board-review.md'), 'utf8');
const [, front, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
const field = (name) => new RegExp(`^${name}:\\s*(.+)$`, 'm').exec(front)?.[1].trim();

describe('agents/board-review.md', () => {
  it('is the light agent awm:board-review on haiku with a bounded turn budget', () => {
    expect(field('name')).toBe('board-review');
    expect(lightAgentType(`awm:${field('name')}`)).toBe(BOARD_REVIEW_AGENT_TYPE);
    expect(field('model')).toBe('haiku');
    expect(Number(field('maxTurns'))).toBe(12);
    expect(field('description')?.length).toBeGreaterThan(20);
  });

  it('allows only the review, read, note, message and create tools, under both MCP prefixes; nothing that claims or updates', () => {
    const tools = field('tools')
      .split(',')
      .map((t) => t.trim())
      .sort();
    const names = ['get_board_review', 'get_task', 'list_tasks', 'add_note', 'post_message', 'create_task'];
    expect(tools).toEqual(names.flatMap((n) => [`mcp__plugin_awm_awm__${n}`, `mcp__awm__${n}`]).sort());
    for (const t of tools) expect(t).not.toMatch(/claim_task|update_task|update_subtask|register_agent|release_task/);
  });

  it('caps notes and proposals, gates proposals on allowProposals and ends with one message', () => {
    expect(body).toContain('unassigned_in_progress');
    expect(body).toContain('at most 15 notes');
    expect(body).toContain('Board review:');
    expect(body).toContain('24 h');
    expect(body).toContain('settings.allowProposals');
    expect(body).toContain('proposal: <short title>');
    expect(body).toContain('at most 5');
    expect(body).toContain('ONE post_message');
    expect(body).toContain('Never call register_agent or claim_task');
  });
});
