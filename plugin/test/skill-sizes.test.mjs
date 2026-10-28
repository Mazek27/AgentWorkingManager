// Token budgets for the skills: they must hold only skill-specific content, not repeat the protocol
// that the MCP instructions (and awm://guide) already give every agent.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '../hooks/scripts/lib.mjs';

const SKILLS = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills');
const size = (name) => readFileSync(join(SKILLS, name, 'SKILL.md')).length;

describe('skill size budgets', () => {
  it('awm-plan, awm-start and awm-orchestrate are each under 6000 bytes', () => {
    for (const name of ['awm-plan', 'awm-start', 'awm-orchestrate']) expect(size(name), name).toBeLessThan(6000);
  });

  it('all skills together are under 45000 bytes', () => {
    const total = readdirSync(SKILLS).reduce((sum, name) => sum + size(name), 0);
    expect(total).toBeLessThan(45000);
  });

  it('awm-start and awm-plan name the protocol version they register with', () => {
    for (const name of ['awm-start', 'awm-plan'])
      expect(readFileSync(join(SKILLS, name, 'SKILL.md'), 'utf8'), name).toMatch(
        new RegExp(`protocolVersion\\W+(= )?\`?${PROTOCOL_VERSION}\\b`),
      );
  });
});
