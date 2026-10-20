// plugin/agents/inbox-digest.md: frontmatter and prompt contract (the agent is `awm:inbox-digest`).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { INBOX_DIGEST_AGENT_TYPE, lightAgentType } from '../hooks/scripts/agent-types.mjs';

const text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'agents', 'inbox-digest.md'), 'utf8');
const [, front, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
const field = (name) => new RegExp(`^${name}:\\s*(.+)$`, 'm').exec(front)?.[1].trim();

describe('agents/inbox-digest.md', () => {
  it('is the light agent awm:inbox-digest on haiku with a short turn budget', () => {
    expect(field('name')).toBe('inbox-digest');
    expect(lightAgentType(`awm:${field('name')}`)).toBe(INBOX_DIGEST_AGENT_TYPE);
    expect(field('model')).toBe('haiku');
    expect(Number(field('maxTurns'))).toBeGreaterThan(0);
    expect(Number(field('maxTurns'))).toBeLessThanOrEqual(8);
    expect(field('description')?.length).toBeGreaterThan(20);
  });

  it('allows only read_messages and get_task, under both MCP prefixes', () => {
    const tools = field('tools')
      .split(',')
      .map((t) => t.trim())
      .sort();
    expect(tools).toEqual([
      'mcp__awm__get_task',
      'mcp__awm__read_messages',
      'mcp__plugin_awm_awm__get_task',
      'mcp__plugin_awm_awm__read_messages',
    ]);
  });

  it('tells the agent to page with limit 100 while nextCursor is set and to return at most 15 lines', () => {
    expect(body).toContain('limit 100');
    expect(body).toContain('nextCursor');
    expect(body).toContain('markRead "page"');
    expect(body).toContain('at most 15 lines');
    expect(body).toContain('fromAgentId null');
  });
});
