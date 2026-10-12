import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { lightAgentType } from '../hooks/scripts/agent-types.mjs';

const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'agents', 'test-runner.md');
const text = readFileSync(file, 'utf8');
const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
const front = Object.fromEntries(
  (match ? match[1] : '').split('\n').map((l) => {
    const i = l.indexOf(':');
    return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
  }),
);

describe('agents/test-runner.md', () => {
  it('has the frontmatter of a cheap, read-and-run agent', () => {
    expect(match).not.toBeNull();
    expect(front.name).toBe('test-runner');
    expect(front.model).toBe('haiku');
    expect(front.description.length).toBeGreaterThan(20);
    const tools = front.tools.split(',').map((t) => t.trim());
    expect(tools).toEqual(['Bash', 'Read', 'Grep', 'Glob']);
    expect(tools).not.toContain('Edit');
    expect(tools).not.toContain('Write');
    expect(Number(front.maxTurns)).toBeGreaterThan(0);
    expect(Number(front.maxTurns)).toBeLessThanOrEqual(30);
  });

  it('forbids full suites and edits, and names the report format', () => {
    expect(text).toMatch(/never run a full suite/i);
    expect(text).toMatch(/never edit files/i);
    expect(text).toContain('Failures:');
  });

  it('is a light agent for the hooks', () => {
    expect(lightAgentType('awm:test-runner')).toBe('awm:test-runner');
  });
});
