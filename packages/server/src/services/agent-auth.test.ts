import {
  AGENT_SECRET_RE,
  type AgentAuthMode,
  agentCredentialOf,
  plainAgentId,
  splitAgentCredential,
} from '@awm/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ForbiddenError } from '../errors.js';
import { EventBus } from '../events.js';
import { AGENT_AUTH_LOG_WINDOW_MS, AGENT_AUTH_REMEDY } from './agent-auth.js';
import {
  agentSecretMatches,
  generateAgentSecret,
  hashAgentSecret,
  type PresentedAgentCredential,
  runWithAgentRequest,
} from './agent-credentials.js';
import { AGENT_SECRET_ROTATE_AFTER_MS } from './agents.js';
import { createServices, runAsUser, type Services } from './index.js';

let close: (() => void) | undefined;
afterEach(() => {
  close?.();
  close = undefined;
});

function setup(mode: AgentAuthMode = 'warn', clock = { t: 1_000_000 }) {
  const { sqlite, db } = openDb(':memory:');
  close = () => sqlite.close();
  const lines: Record<string, unknown>[] = [];
  const services = createServices(db, new EventBus(), {
    agentAuth: { mode, log: { warn: (msg, fields) => lines.push({ msg, ...fields }) }, now: () => clock.t },
  });
  const outcomes: string[] = [];
  services.agentAuth.onOutcome((o) => outcomes.push(o));
  return { services, sqlite, lines, outcomes, clock };
}

/** Runs `fn` as a request presenting `credentials`. */
const presenting = <T>(credentials: PresentedAgentCredential[], fn: () => T): T =>
  runWithAgentRequest({ credentials, ip: '10.0.0.7' }, fn);

const register = (s: Services, name = 'a1', creds: PresentedAgentCredential[] = []) =>
  presenting(creds, () => s.agents.register({ name, project: 'demo' }));

describe('agent secrets', () => {
  it('are 22-char base64url, stored as sha256 hex and compared in constant time', () => {
    const secret = generateAgentSecret();
    expect(secret).toMatch(AGENT_SECRET_RE);
    expect(generateAgentSecret()).not.toBe(secret);
    const hash = hashAgentSecret(secret);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(agentSecretMatches(secret, hash)).toBe(true);
    expect(agentSecretMatches(`${secret}x`, hash)).toBe(false);
    expect(agentSecretMatches('', hash)).toBe(false);
    expect(agentSecretMatches(secret, 'not-hex')).toBe(false);
  });

  it('compound credentials split at the first dot', () => {
    expect(splitAgentCredential('abc.s3cr.et')).toEqual({ agentId: 'abc', secret: 's3cr.et' });
    expect(splitAgentCredential('abc')).toBeNull();
    expect(splitAgentCredential('.x')).toBeNull();
    expect(splitAgentCredential('abc.')).toBeNull();
    expect(plainAgentId('abc.xyz')).toBe('abc');
    expect(plainAgentId('abc')).toBe('abc');
    expect(agentCredentialOf('abc', 'xyz')).toBe('abc.xyz');
  });
});

describe('register: issue / keep / withhold / rotate', () => {
  it('issues a secret to a new agent, keeps it with proof, withholds it from a live agent without proof', () => {
    const { services, sqlite } = setup();
    const first = register(services);
    expect(first.credential).toBe('issued');
    expect(first.secret).toMatch(AGENT_SECRET_RE);
    const id = first.agent.id;
    const stored = sqlite.prepare('SELECT secret_hash FROM agents WHERE id = ?').pluck().get(id) as string;
    expect(stored).toBe(hashAgentSecret(first.secret!));
    // never on the Agent object
    expect(first.agent).not.toHaveProperty('secretHash');
    expect(services.agents.get(id)).not.toHaveProperty('secretHash');
    expect(JSON.stringify(services.agents.list())).not.toContain(stored);

    for (const creds of [
      [{ secret: first.secret!, source: 'header' as const }],
      [{ agentId: id, secret: first.secret!, source: 'agent-header' as const }],
      [{ agentId: id, secret: first.secret!, source: 'bearer' as const }],
    ]) {
      const kept = register(services, 'a1', creds);
      expect(kept).toMatchObject({ credential: 'kept', secret: null });
    }
    // no proof, a wrong secret, or the secret presented for another agent: withheld, the stored hash is unchanged
    for (const creds of [
      [],
      [{ secret: 'wrong', source: 'header' as const }],
      [{ agentId: 'other', secret: first.secret!, source: 'bearer' as const }],
    ]) {
      expect(register(services, 'a1', creds)).toMatchObject({ credential: 'withheld', secret: null });
    }
    expect(sqlite.prepare('SELECT secret_hash FROM agents WHERE id = ?').pluck().get(id)).toBe(stored);
  });

  it('rotates the secret only of an agent silent for longer than the rotation threshold (default 60 min)', () => {
    const { services, sqlite } = setup();
    expect(services.agents.secretRotateAfterMs).toBe(AGENT_SECRET_ROTATE_AFTER_MS);
    const first = register(services);
    const id = first.agent.id;
    const seenAgo = (ms: number) =>
      sqlite
        .prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?')
        .run(new Date(Date.now() - ms).toISOString(), id);
    // silent past the threshold: a new secret, the old one stops working
    seenAgo(AGENT_SECRET_ROTATE_AFTER_MS + 60_000);
    const rotated = register(services);
    expect(rotated.credential).toBe('issued');
    expect(rotated.secret).not.toBe(first.secret);
    expect(services.agents.secretHashOf(id)).toBe(hashAgentSecret(rotated.secret!));
    // canRotate lets a live agent rotate
    expect(services.agents.register({ name: 'a1', project: 'demo' }, { canRotate: () => true }).credential).toBe(
      'issued',
    );
  });

  it('withholds the secret of a stale or removed agent that is not silent past the threshold (AWM-534)', () => {
    const { services, sqlite } = setup();
    const first = register(services);
    const id = first.agent.id;
    const stored = services.agents.secretHashOf(id);
    // An orchestrator waiting 20 min on its implementer: idle-removed (cleanup), then marked stale.
    sqlite
      .prepare('UPDATE agents SET last_seen_at = ?, stale_at = ?, removed_at = ? WHERE id = ?')
      .run(
        new Date(Date.now() - 20 * 60_000).toISOString(),
        new Date(Date.now() - 5 * 60_000).toISOString(),
        new Date(Date.now() - 11 * 60_000).toISOString(),
        id,
      );
    expect(register(services)).toMatchObject({ credential: 'withheld', secret: null });
    expect(services.agents.secretHashOf(id)).toBe(stored);
    // the re-register still restores and un-marks it; its own secret keeps working (kept)
    expect(services.agents.get(id)).toMatchObject({ staleAt: null, removedAt: null });
    expect(register(services, 'a1', [{ secret: first.secret!, source: 'header' }])).toMatchObject({
      credential: 'kept',
    });
    // removed after its last task was done, re-registering right away (e.g. /awm:awm-update): withheld as well
    sqlite.prepare('UPDATE agents SET removed_at = ? WHERE id = ?').run(new Date().toISOString(), id);
    expect(register(services).credential).toBe('withheld');
    expect(services.agents.secretHashOf(id)).toBe(stored);
  });

  it('secretRotateAfterMs: a custom threshold, <= 0 never rotates on silence', () => {
    for (const [after, expected] of [
      [5 * 60_000, 'issued'],
      [0, 'withheld'],
    ] as const) {
      const { sqlite, db } = openDb(':memory:');
      try {
        const services = createServices(db, new EventBus(), { secretRotateAfterMs: after });
        const id = register(services).agent.id;
        sqlite
          .prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?')
          .run(new Date(Date.now() - 10 * 60_000).toISOString(), id);
        expect(register(services).credential).toBe(expected);
      } finally {
        sqlite.close();
      }
    }
  });

  it('issues a secret to a legacy agent (none stored yet)', () => {
    const { services, sqlite } = setup();
    const id = register(services).agent.id;
    sqlite.prepare('UPDATE agents SET secret_hash = NULL WHERE id = ?').run(id);
    expect(register(services).credential).toBe('issued');
  });

  it('rotateSecret issues a new one and 404s an unknown agent', () => {
    const { services } = setup();
    const first = register(services);
    const next = services.agents.rotateSecret(first.agent.id);
    expect(next).toMatch(AGENT_SECRET_RE);
    expect(services.agents.secretHashOf(first.agent.id)).toBe(hashAgentSecret(next));
    expect(() => services.agents.rotateSecret('nope')).toThrow('Agent not found: nope');
  });
});

describe('agentAuth.verify / enforce', () => {
  const where = { transport: 'rest' as const, route: 'POST /api/tasks/x/claim' };

  it('outcomes ok / missing / mismatch / legacy; unknown agents are not verified', () => {
    const { services, sqlite, outcomes } = setup('warn');
    const { agent, secret } = register(services);
    const v = (creds: PresentedAgentCredential[], extra: PresentedAgentCredential[] = []) =>
      presenting(creds, () => services.agentAuth.verify(agent.id, where, extra));
    expect(v([{ secret: secret!, source: 'header' }])).toBe('ok');
    expect(v([], [{ agentId: agent.id, secret: secret!, source: 'argument' }])).toBe('ok');
    expect(v([])).toBe('missing');
    // a credential for another agent is not one for this agent
    expect(v([{ agentId: 'other', secret: secret!, source: 'agent-header' }])).toBe('missing');
    expect(v([{ secret: 'nope', source: 'header' }])).toBe('mismatch');
    // one valid candidate among others is enough
    expect(
      v([
        { secret: 'nope', source: 'header' },
        { agentId: agent.id, secret: secret!, source: 'bearer' },
      ]),
    ).toBe('ok');
    sqlite.prepare('UPDATE agents SET secret_hash = NULL WHERE id = ?').run(agent.id);
    expect(v([{ secret: secret!, source: 'header' }])).toBe('legacy');
    expect(services.agentAuth.verify('unknown', where)).toBeNull();
    expect(outcomes).toEqual(['ok', 'ok', 'missing', 'missing', 'mismatch', 'ok', 'legacy']);
  });

  it('off verifies nothing; warn never throws; on throws ForbiddenError for every outcome but ok', () => {
    for (const mode of ['off', 'warn', 'on'] as const) {
      const { services, outcomes } = setup(mode);
      const { agent, secret } = register(services);
      expect(services.agentAuth.mode).toBe(mode);
      const enforce = (creds: PresentedAgentCredential[]) => () =>
        presenting(creds, () => services.agentAuth.enforce(agent.id, where));
      expect(enforce([{ secret: secret!, source: 'header' }])()).toBe(mode === 'off' ? null : 'ok');
      if (mode === 'on') {
        expect(enforce([])).toThrow(ForbiddenError);
        expect(enforce([])).toThrow(`Forbidden: agent credential required for ${agent.id}: ${AGENT_AUTH_REMEDY}`);
        expect(enforce([{ secret: 'x', source: 'header' }])).toThrow(
          `Forbidden: invalid agent credential for ${agent.id}: ${AGENT_AUTH_REMEDY}`,
        );
      } else {
        expect(enforce([])()).toBe(mode === 'off' ? null : 'missing');
        expect(enforce([{ secret: 'x', source: 'header' }])()).toBe(mode === 'off' ? null : 'mismatch');
      }
      if (mode === 'off') expect(outcomes).toEqual([]);
      close?.();
      close = undefined;
    }
  });

  it('logs a non-ok outcome once per agent + outcome per 10 minutes, with ip, user and route; never the secret', () => {
    const clock = { t: 5_000_000 };
    const { services, lines } = setup('warn', clock);
    const { agent, secret } = register(services);
    const user = services.users.create({ name: 'Ola', role: 'member' }).user;
    const call = (creds: PresentedAgentCredential[]) =>
      runAsUser({ id: user.id, name: user.name, role: user.role }, () =>
        presenting(creds, () => services.agentAuth.verify(agent.id, where)),
      );
    call([]);
    call([]);
    call([{ secret: `${secret}x`, source: 'header' }]);
    call([{ secret: secret!, source: 'header' }]);
    const record = (outcome: string) => ({
      msg: `agent credential ${outcome}`,
      agentId: agent.id,
      agentName: 'a1',
      outcome,
      transport: 'rest',
      route: 'POST /api/tasks/x/claim',
      ip: '10.0.0.7',
      user: 'Ola',
      mode: 'warn',
    });
    expect(lines).toEqual([record('missing'), record('mismatch')]);
    clock.t += AGENT_AUTH_LOG_WINDOW_MS;
    call([]);
    expect(lines).toHaveLength(3);
    expect(JSON.stringify(lines)).not.toContain(secret!);
  });
});
