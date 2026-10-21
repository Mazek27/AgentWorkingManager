import type { AgentAuthMode, AgentAuthOutcome } from '@awm/shared';
import { ForbiddenError } from '../errors.js';
import { type Logger, logger } from '../log.js';
import {
  currentAgentRequest,
  type PresentedAgentCredential,
  presentedAgentCredentials,
  presentsValidSecret,
} from './agent-credentials.js';
import type { AgentsService } from './agents.js';
import { currentUser } from './request-user.js';

/** Appended to every agent-auth 403 so the model knows the fix, not only the refusal. */
export const AGENT_AUTH_REMEDY =
  'pass the agentCredential (<agentId>.<secret>) that register_agent returned as agentId. Without one, call register_agent with your own name, or, as a subagent, do not call AWM tools and report to your parent in your final message.';

/** At most one log line per agent + outcome in this window (a busy agent must not flood the log). */
export const AGENT_AUTH_LOG_WINDOW_MS = 10 * 60_000;

export interface AgentAuthConfig {
  /** `AWM_AGENT_AUTH` (default `off` here; `awm serve` defaults to `warn`). */
  mode?: AgentAuthMode;
  /** Logger of the audit record (default the structured logger, subsystem `agent-auth`). */
  log?: Pick<Logger, 'warn'>;
  /** Clock of the log rate limit (default `Date.now`). */
  now?: () => number;
}

/** Where the acting agent acts: transport and route (`POST /api/tasks/x/claim`) or MCP tool name. */
export interface AgentAuthWhere {
  transport: 'rest' | 'mcp';
  route: string;
}

export type AgentAuthService = ReturnType<typeof createAgentAuthService>;

/**
 * Verification of the acting agent's identity (CONTRACT "Agent credentials"). `verify` compares the secrets the
 * request presents (header, compound `x-awm-agent-id`, Bearer suffix, plus `extra`, e.g. a compound MCP `agentId`)
 * with the agent's stored hash: `ok`, `missing`, `mismatch` or `legacy` (no secret issued yet). Mode `off` verifies
 * nothing; `warn` and `on` count every outcome and log a non-`ok` one (rate limited); `enforce` in mode `on` throws
 * ForbiddenError for a non-`ok` outcome. Unknown agents are not verified (the callers keep their behaviour).
 */
export function createAgentAuthService(
  deps: { agents: Pick<AgentsService, 'get' | 'secretHashOf'> },
  config: AgentAuthConfig = {},
) {
  const mode: AgentAuthMode = config.mode ?? 'off';
  const log = config.log ?? logger('agent-auth');
  const clock = config.now ?? Date.now;
  const lastLogged = new Map<string, number>();
  const listeners: ((outcome: AgentAuthOutcome) => void)[] = [];

  const audit = (agentId: string, name: string, outcome: AgentAuthOutcome, where: AgentAuthWhere) => {
    const key = `${agentId}\u0000${outcome}`;
    const t = clock();
    const last = lastLogged.get(key);
    if (last !== undefined && t - last < AGENT_AUTH_LOG_WINDOW_MS) return;
    lastLogged.set(key, t);
    const ip = currentAgentRequest()?.ip;
    const user = currentUser();
    log.warn(`agent credential ${outcome}`, {
      agentId,
      agentName: name,
      outcome,
      transport: where.transport,
      route: where.route,
      ip: ip ?? null,
      user: user ? user.name : null,
      mode,
    });
  };

  const verify = (
    agentId: string,
    where: AgentAuthWhere,
    extra: PresentedAgentCredential[] = [],
  ): AgentAuthOutcome | null => {
    if (mode === 'off') return null;
    const agent = deps.agents.get(agentId);
    if (!agent) return null;
    const hash = deps.agents.secretHashOf(agentId);
    const candidates = [...extra, ...presentedAgentCredentials()].filter(
      (c) => c.agentId === undefined || c.agentId === agentId,
    );
    const outcome: AgentAuthOutcome =
      hash === null
        ? 'legacy'
        : candidates.length === 0
          ? 'missing'
          : presentsValidSecret(candidates, agentId, hash)
            ? 'ok'
            : 'mismatch';
    for (const l of listeners) l(outcome);
    if (outcome !== 'ok') audit(agentId, agent.name, outcome, where);
    return outcome;
  };

  return {
    mode,
    verify,
    /** `verify`, then in mode `on` a ForbiddenError (REST 403, MCP `isError`) for any outcome but `ok`. */
    enforce(agentId: string, where: AgentAuthWhere, extra: PresentedAgentCredential[] = []): AgentAuthOutcome | null {
      const outcome = verify(agentId, where, extra);
      if (mode === 'on' && outcome !== null && outcome !== 'ok') {
        throw new ForbiddenError(
          outcome === 'mismatch'
            ? `Forbidden: invalid agent credential for ${agentId}: ${AGENT_AUTH_REMEDY}`
            : `Forbidden: agent credential required for ${agentId}: ${AGENT_AUTH_REMEDY}`,
        );
      }
      return outcome;
    },
    /** Called with every outcome (`awm_agent_auth_total`); returns the unsubscribe function. */
    onOutcome(listener: (outcome: AgentAuthOutcome) => void): () => void {
      listeners.push(listener);
      return () => {
        const i = listeners.indexOf(listener);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
  };
}
