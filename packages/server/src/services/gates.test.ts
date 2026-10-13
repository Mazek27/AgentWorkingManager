// Gates (CONTRACT "Gates"): the per-project gate settings, their PATCH merge and the admin-only gate commands.
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PROJECT_GATES,
  GateCheckSchema,
  ProjectGatesSchema,
  RecordGateCheckInput,
  WEBHOOK_EVENT_TYPES,
  formatGateNote,
  gateSummary,
  type GateCheck,
} from '@awm/shared';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { ForbiddenError } from '../errors.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { GATE_COMMANDS_FORBIDDEN } from './projects.js';
import { createServices, registerAgentResult, runAsUser, type Services } from './index.js';

let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  svc = createServices(opened.db, new EventBus());
});

afterEach(() => sqlite.close());

const SHA = 'a'.repeat(40);

const updates = (projectId: string) =>
  svc.activity
    .listForProject(projectId, 50)
    .filter((a) => a.type === 'project.updated')
    .map((a) => a.payload);

describe('gate schemas and helpers', () => {
  it('DEFAULT_PROJECT_GATES is valid, off and deep-frozen', () => {
    expect(ProjectGatesSchema.parse(DEFAULT_PROJECT_GATES)).toEqual(DEFAULT_PROJECT_GATES);
    expect(DEFAULT_PROJECT_GATES.enabled).toBe(false);
    expect(Object.isFrozen(DEFAULT_PROJECT_GATES)).toBe(true);
    expect(Object.isFrozen(DEFAULT_PROJECT_GATES.ignorePaths)).toBe(true);
  });

  it('accepts an open gate name, rejects bad names, a short sha and a client ok', () => {
    const base = { step: 'push', sha: SHA, base: 'origin/main', dirty: false, mode: 'warn' } as const;
    const parsed = RecordGateCheckInput.parse({ ...base, ok: true, results: [{ gate: 'review', status: 'pass', detail: '' }] });
    expect(parsed).not.toHaveProperty('ok');
    expect(RecordGateCheckInput.safeParse({ ...base, results: [{ gate: 'Bad-name', status: 'pass', detail: '' }] }).success).toBe(false);
    expect(RecordGateCheckInput.safeParse({ ...base, sha: 'abc1234', results: [] }).success).toBe(false);
    expect(RecordGateCheckInput.safeParse({ ...base, step: 'deploy', results: [] }).success).toBe(false);
    expect(GateCheckSchema.safeParse({ ...base, checkedAt: 'x', ok: true, results: [] }).success).toBe(true);
  });

  it('gateSummary counts results; null without a check', () => {
    expect(gateSummary(null)).toBeNull();
    expect(
      gateSummary({
        results: [
          { gate: 'size', status: 'fail', detail: '' },
          { gate: 'build', status: 'pass', detail: '' },
          { gate: 'test', status: 'skip', detail: '' },
          { gate: 'protectedPaths', status: 'fail', detail: '' },
        ],
      }),
    ).toEqual({ passed: 1, failed: 2, skipped: 1, failedGates: ['size', 'protectedPaths'] });
  });

  it('formatGateNote: summary line, one line per result, fenced tails of failing outputs only', () => {
    const check: Omit<GateCheck, 'checkedAt' | 'ok'> = {
      step: 'push',
      sha: SHA,
      base: 'origin/main',
      dirty: true,
      mode: 'block',
      results: [
        { gate: 'size', status: 'pass', detail: '120 lines, 4 files' },
        { gate: 'build', status: 'fail', detail: 'exit 2 in 12 s' },
        { gate: 'test', status: 'skip', detail: 'build failed' },
      ],
    };
    const note = formatGateNote(check, { build: 'error TS2322\n```x```\n', size: 'ignored (passed)' });
    expect(note).toBe(
      [
        'gates: 1 passed, 1 failed, 1 skipped — HEAD aaaaaaa vs origin/main (push, mode block), uncommitted changes',
        '',
        '- ok size: 120 lines, 4 files',
        '- FAIL build: exit 2 in 12 s',
        '- skip test: build failed',
        '',
        'build output:',
        '',
        '````',
        'error TS2322\n```x```',
        '````',
      ].join('\n'),
    );
    const clean = formatGateNote({ ...check, dirty: false, results: [{ gate: 'size', status: 'pass', detail: 'ok' }] });
    expect(clean.split('\n')[0]).toBe('gates: 1 passed, 0 failed — HEAD aaaaaaa vs origin/main (push, mode block)');
  });

  it('formatGateNote caps the output tails at 6000 chars in total, keeping the end', () => {
    const fail = (gate: string) => ({ gate, status: 'fail' as const, detail: 'exit 1' });
    const note = formatGateNote(
      { step: 'manual', sha: SHA, base: 'main', dirty: false, mode: 'warn', results: [fail('build'), fail('test')] },
      { build: `${'x'.repeat(5000)}END1`, test: `${'y'.repeat(5000)}END2` },
    );
    expect(note).toContain('END1');
    expect(note).toContain('END2');
    expect(note).toContain('…');
    const tails = note.split('\n').filter((l) => /^[xy…]/.test(l));
    expect(tails.reduce((n, l) => n + l.length, 0)).toBe(6000);
  });

  it('task.gate_checked is an activity type but not a webhook event', () => {
    expect((WEBHOOK_EVENT_TYPES as readonly string[]).includes('task.gate_checked')).toBe(false);
    expect((WEBHOOK_EVENT_TYPES as readonly string[]).includes('task.returned')).toBe(true);
  });
});

describe('project gates: service', () => {
  it('a new project and a new task start with the defaults (gates off, gateCheck null)', () => {
    const p = svc.projects.create({ name: 'demo' });
    expect(p.gates).toEqual(DEFAULT_PROJECT_GATES);
    const t = svc.tasks.create({ projectId: p.id, title: 'x' });
    expect(t.gateCheck).toBeNull();
    expect(svc.tasks.mustGet(t.id).gateCheck).toBeNull();
  });

  it('merges a patch (arrays replace), records project.updated [gates]; the same values are a no-op', () => {
    const p = svc.projects.create({ name: 'demo' });
    const next = svc.projects.update(p.id, { gates: { enabled: true, maxLines: 600, protectedPaths: ['deploy/**'] } });
    expect(next.gates).toEqual({ ...DEFAULT_PROJECT_GATES, enabled: true, maxLines: 600, protectedPaths: ['deploy/**'] });
    expect(svc.projects.mustGet(p.id).gates).toEqual(next.gates);
    expect(updates(p.id)).toEqual([{ changed: ['gates'] }]);

    const again = svc.projects.update(p.id, { gates: { maxLines: 600, protectedPaths: ['deploy/**'] } });
    expect(again.updatedAt).toBe(next.updatedAt);
    expect(updates(p.id)).toHaveLength(1);

    const replaced = svc.projects.update(p.id, { gates: { ignorePaths: ['dist/**'], mode: 'block' } });
    expect(replaced.gates).toMatchObject({ ignorePaths: ['dist/**'], mode: 'block', maxLines: 600, enabled: true });
  });

  it('gate commands: anyone may leave them alone; agents and non-admin users may not change them', () => {
    const reg = svc.agents.register({ name: 'alice', project: 'demo' });
    const pid = reg.project.id;
    const agent = { agentId: reg.agent.id };
    // Agents may change the other gate fields.
    expect(svc.projects.update(pid, { gates: { enabled: true } }, agent).gates.enabled).toBe(true);
    expect(() => svc.projects.update(pid, { gates: { buildCommand: 'pnpm build' } }, agent)).toThrow(ForbiddenError);
    expect(() => svc.projects.update(pid, { gates: { testCommand: 'pnpm test' } }, { via: 'mcp' })).toThrow(
      GATE_COMMANDS_FORBIDDEN,
    );
    // A UI request that names an (unknown) agent counts as an agent.
    expect(() => svc.projects.update(pid, { gates: { testCommand: 'x' } }, undefined, { agentRequest: true })).toThrow(
      ForbiddenError,
    );

    const { user: member } = svc.users.create({ name: 'Ola', role: 'member' });
    const asMember = { id: member.id, name: member.name, role: member.role };
    expect(() => runAsUser(asMember, () => svc.projects.update(pid, { gates: { buildCommand: 'make' } }))).toThrow(
      ForbiddenError,
    );

    const { user: admin } = svc.users.create({ name: 'Root', role: 'admin' });
    const asAdmin = { id: admin.id, name: admin.name, role: admin.role };
    const set = runAsUser(asAdmin, () => svc.projects.update(pid, { gates: { buildCommand: 'pnpm build', testCommand: 'pnpm test' } }));
    expect(set.gates).toMatchObject({ buildCommand: 'pnpm build', testCommand: 'pnpm test' });

    // Unchanged command values pass for anyone; the local owner (no request user) may change them.
    expect(svc.projects.update(pid, { gates: { buildCommand: 'pnpm build', maxFiles: 20 } }, agent).gates.maxFiles).toBe(20);
    expect(runAsUser(asMember, () => svc.projects.update(pid, { gates: { ...set.gates, mode: 'block' } })).gates.mode).toBe('block');
    expect(svc.projects.update(pid, { gates: { testCommand: null } }).gates.testCommand).toBeNull();
  });

  it('register_agent returns the project gates', () => {
    const first = svc.agents.register({ name: 'alice', project: 'demo' });
    expect(registerAgentResult(first).gates).toEqual(DEFAULT_PROJECT_GATES);
    svc.projects.update(first.project.id, { gates: { enabled: true, maxFiles: 20 } });
    const again = registerAgentResult(svc.agents.register({ name: 'alice', project: 'demo' }));
    expect(again.gates).toMatchObject({ enabled: true, maxFiles: 20 });
  });
});

describe('project gates: REST', () => {
  let app: Hono;

  beforeEach(() => {
    app = createApp({
      services: svc,
      bus: new EventBus(),
      mcp: createMcpHandler(svc),
      port: 4000,
      staticDir: '/nonexistent-awm-static-dir',
    });
  });

  const patch = (id: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(`/api/projects/${id}`, {
      method: 'PATCH',
      headers: { host: 'localhost:4000', 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  it('GET returns gates; PATCH merges them and maps "" commands to null', async () => {
    const p = svc.projects.create({ name: 'demo' });
    const got = await app.request(`/api/projects/${p.id}`, { headers: { host: 'localhost:4000' } });
    expect(((await got.json()) as { gates: unknown }).gates).toEqual(DEFAULT_PROJECT_GATES);

    const res = await patch(p.id, { gates: { enabled: true, buildCommand: '  ', testCommand: 'pnpm test', baseBranch: '' } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { gates: Record<string, unknown> };
    expect(body.gates).toMatchObject({ enabled: true, buildCommand: null, testCommand: 'pnpm test', baseBranch: null });
  });

  it('400 on an invalid glob or limit', async () => {
    const p = svc.projects.create({ name: 'demo' });
    for (const gates of [
      { protectedPaths: [''] },
      { protectedPaths: ['x'.repeat(201)] },
      { ignorePaths: Array.from({ length: 51 }, (_, i) => `a${i}`) },
      { maxLines: 0 },
      { maxFiles: 1.5 },
      { commandTimeoutSec: 5 },
      { commandTimeoutSec: 3601 },
      { mode: 'strict' },
      { steps: ['deploy'] },
      { buildCommand: 'x'.repeat(1001) },
    ]) {
      const res = await patch(p.id, { gates });
      expect(res.status, JSON.stringify(gates)).toBe(400);
    }
    expect(svc.projects.mustGet(p.id).gates).toEqual(DEFAULT_PROJECT_GATES);
  });

  it('403 for a command change with an agent header (known or unknown) or a member token; 200 for an admin token', async () => {
    const reg = svc.agents.register({ name: 'alice', project: 'demo' });
    const pid = reg.project.id;
    for (const id of [reg.agent.id, 'no-such-agent']) {
      const res = await patch(pid, { gates: { buildCommand: 'pnpm build' } }, { 'x-awm-agent-id': id });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: GATE_COMMANDS_FORBIDDEN });
    }
    // The agent may still change the other fields.
    expect((await patch(pid, { gates: { maxLines: 300 } }, { 'x-awm-agent-id': reg.agent.id })).status).toBe(200);

    const member = svc.users.create({ name: 'Ola', role: 'member' });
    const denied = await patch(pid, { gates: { testCommand: 'pnpm test' } }, { authorization: `Bearer ${member.token}` });
    expect(denied.status).toBe(403);

    const admin = svc.users.create({ name: 'Root', role: 'admin' });
    const okRes = await patch(pid, { gates: { testCommand: 'pnpm test' } }, { authorization: `Bearer ${admin.token}` });
    expect(okRes.status).toBe(200);
    expect(svc.projects.mustGet(pid).gates).toMatchObject({ maxLines: 300, testCommand: 'pnpm test', buildCommand: null });
  });
});
