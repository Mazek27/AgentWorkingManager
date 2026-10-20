import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Agent credentials (CONTRACT "Agent credentials"): the secret the server issues on registration, how it is stored
 * (sha256 hex only) and compared (constant time), and the credentials one request presents.
 */

/** A new agent secret: 16 random bytes, base64url (22 characters, 128 bit). Returned once, never stored in clear. */
export const generateAgentSecret = (): string => randomBytes(16).toString('base64url');

/** The stored form of a secret: sha256 hex. */
export const hashAgentSecret = (secret: string): string => createHash('sha256').update(secret, 'utf8').digest('hex');

/** Constant-time check of a presented secret against the stored sha256 hex (any presented length). */
export function agentSecretMatches(presented: string, storedHash: string): boolean {
  const expected = Buffer.from(storedHash, 'hex');
  const actual = createHash('sha256').update(presented, 'utf8').digest();
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}

/** Where a request presented an agent secret. */
export type CredentialSource = 'header' | 'agent-header' | 'bearer' | 'argument';

/**
 * One presented secret. `agentId` = the agent it was presented for (compound `x-awm-agent-id`, Bearer suffix, MCP
 * argument); undefined = for whichever agent the request acts as (`x-awm-agent-secret`). Never log `secret`.
 */
export interface PresentedAgentCredential {
  agentId?: string;
  secret: string;
  source: CredentialSource;
}

/** The request-scoped agent credentials and the audit details of the log line. */
export interface AgentRequestContext {
  credentials: PresentedAgentCredential[];
  /** The resolved client IP (CONTRACT "Reverse proxy"); undefined when unknown. */
  ip?: string;
}

const storage = new AsyncLocalStorage<AgentRequestContext>();

/** Runs `fn` with the request's presented agent credentials (the HTTP middleware wraps every `/api` and `/mcp` request). */
export function runWithAgentRequest<T>(ctx: AgentRequestContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/** The current request's agent context; undefined outside a request (sweeps, CLI, in-process calls). */
export function currentAgentRequest(): AgentRequestContext | undefined {
  return storage.getStore();
}

/** The current request's presented credentials ([] outside a request). */
export function presentedAgentCredentials(): PresentedAgentCredential[] {
  return storage.getStore()?.credentials ?? [];
}

/** True when one of `credentials` (for `agentId` or for any agent) matches `storedHash`. */
export function presentsValidSecret(
  credentials: PresentedAgentCredential[],
  agentId: string,
  storedHash: string | null,
): boolean {
  if (storedHash === null) return false;
  let ok = false;
  // Every candidate is compared (no early exit), so the time does not tell which one matched.
  for (const c of credentials)
    if ((c.agentId === undefined || c.agentId === agentId) && agentSecretMatches(c.secret, storedHash)) ok = true;
  return ok;
}
