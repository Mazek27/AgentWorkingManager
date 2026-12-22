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

  // A per-skill cap instead of a total (AWM-818): skills load one at a time on demand, so one invocation's cost is
  // what matters; a total cap made every new skill fight the others for bytes.
  it('every skill is under 7000 bytes', () => {
    for (const name of readdirSync(SKILLS)) expect(size(name), name).toBeLessThan(7000);
  });

  it('awm-start and awm-plan name the protocol version they register with', () => {
    for (const name of ['awm-start', 'awm-plan'])
      expect(readFileSync(join(SKILLS, name, 'SKILL.md'), 'utf8'), name).toMatch(
        new RegExp(`protocolVersion\\W+(= )?\`?${PROTOCOL_VERSION}\\b`),
      );
  });
});

describe('awm-ship skill', () => {
  it('names the lease script, the gate script and the number re-check', () => {
    const text = readFileSync(join(SKILLS, 'awm-ship', 'SKILL.md'), 'utf8');
    for (const s of ['awm-lock.mjs', 'awm-gate.mjs', 'acquire_lease', 'reserve_number', 'gh pr merge'])
      expect(text, s).toContain(s);
    expect(readFileSync(join(SKILLS, 'awm-handoff', 'SKILL.md'), 'utf8')).toContain('/awm:awm-ship');
  });
});

describe('awm-cleanup skill', () => {
  // The server does not check who holds a task on a status change, so these two rules live only in the skill.
  it('asks before it writes and leaves tasks of live agents alone', () => {
    const text = readFileSync(join(SKILLS, 'awm-cleanup', 'SKILL.md'), 'utf8');
    expect(text).toContain('Set aside every task a live agent holds');
    const ask = text.indexOf('ask once.**');
    expect(ask).toBeGreaterThan(0);
    for (const write of ['update_task {', 'link_tasks {']) expect(text.indexOf(write), write).toBeGreaterThan(ask);
  });
});
