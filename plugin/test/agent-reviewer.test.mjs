// plugin/agents/reviewer.md (awm:reviewer): frontmatter and the rules the awm-review skill no longer repeats.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const text = readFileSync(join(PLUGIN, 'agents', 'reviewer.md'), 'utf8');

function frontmatter(src) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(src);
  expect(m).not.toBeNull();
  const out = {};
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':');
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

describe('agents/reviewer.md', () => {
  const fm = frontmatter(text);

  it('has LF endings, the name, a description and the sonnet default model', () => {
    expect(text).not.toContain('\r');
    expect(fm.name).toBe('reviewer');
    expect(fm.description.length).toBeGreaterThan(20);
    expect(fm.model).toBe('sonnet');
  });

  it('allows reading, Bash and Write but not Edit, and no unsupported fields', () => {
    const tools = fm.tools.split(',').map((t) => t.trim());
    expect(tools).toEqual(expect.arrayContaining(['Read', 'Grep', 'Glob', 'Bash', 'Write']));
    expect(tools).not.toContain('Edit');
    for (const k of ['hooks', 'mcpServers', 'permissionMode']) expect(fm).not.toHaveProperty(k);
  });

  it('holds the review loop, the findings format and the apply command', () => {
    for (const s of ['confirmed', 'uncertain', 'rejected', 'scenario', 'diffCommand', 'existingReview', '"findings"']) {
      expect(text).toContain(s);
    }
    expect(text).toContain(
      '<awm> awm-review apply --task <taskId> --agent <agentId> --level <level> --base-sha <sha> --focus <focus> --model <model> --findings "<file>"',
    );
    expect(text).toContain("<<'EOF'");
    expect(text).toContain('UTF8Encoding $false');
    expect(text).toContain('partialFailure');
  });

  it('carries the focus, the severity and the verdict', () => {
    for (const s of [
      'focus',
      'security',
      'correctness',
      'injection',
      'authz',
      'secrets',
      'severity',
      '`low`, `medium` or `high`',
      'verdict',
    ]) {
      expect(text).toContain(s);
    }
    expect(text).toContain('Never edit a file in the repository');
  });

  it('is used by the awm-review skill with a general-purpose fallback', () => {
    const skill = readFileSync(join(PLUGIN, 'skills', 'awm-review', 'SKILL.md'), 'utf8');
    expect(skill).toContain('subagent_type: "awm:reviewer"');
    expect(skill).toContain('general-purpose');
  });
});
