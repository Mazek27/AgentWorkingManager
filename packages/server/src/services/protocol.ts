import { AWM_PROTOCOL_VERSION, agentCredentialOf, type ProtocolStatus, type RegisterAgentResult } from '@awm/shared';
import type { RegisterResult } from './agents.js';

/**
 * One-line notice for `register_agent` when the client's protocol differs from the server's
 * (undefined when current). Agents relay it to the user once; it never fails the call.
 */
export function protocolNotice(
  status: ProtocolStatus,
  client?: number | null,
  server: number = AWM_PROTOCOL_VERSION,
): string | undefined {
  if (status === 'current') return undefined;
  if (status === 'newer') {
    return `Your AWM instructions are protocol ${client}; this AWM server is older (protocol ${server}). Some steps may not work. Tell the user once: rebuild and restart AWM.`;
  }
  const declared = client === undefined || client === null ? 'unversioned (protocol 0)' : `protocol ${client}`;
  return `Your AWM instructions are ${declared}; this server speaks protocol ${server}. Follow the server's MCP instructions. Tell the user once: run "awm init <repo>" to refresh CLAUDE.md, or update the awm plugin.`;
}

/** The `register_agent` / `POST /api/agents/register` payload: AgentsService.register output plus the protocol notice. */
export function registerAgentResult(r: RegisterResult, clientProtocol?: number | null): RegisterAgentResult {
  const notice = protocolNotice(r.protocolStatus, clientProtocol);
  return {
    agentId: r.agent.id,
    // CONTRACT "Agent credentials": `credential`, plus `agentSecret` / `agentCredential` when this call issued one.
    ...credentialFields(r),
    projectId: r.project.id,
    projectName: r.project.name,
    role: r.agent.role,
    parentAgentId: r.agent.parentAgentId,
    // CONTRACT "Agent pause and stop"
    paused: r.agent.pausedAt !== null,
    pauseReason: r.agent.pauseReason,
    stopRequested: r.agent.stopRequestedAt !== null,
    stopReason: r.agent.stopReason,
    protocolVersion: r.protocolVersion,
    ...(notice ? { protocolNotice: notice } : {}),
    claimableTasks: r.claimableTasks,
    otherOpenCount: r.otherOpenCount,
    unreadMessages: r.unreadMessages,
    liveAgents: r.liveAgents,
    recentHandoffs: r.recentHandoffs,
    projectNotes: r.projectNotes,
    decisions: r.decisions,
    reviewRequired: r.project.reviewRequired,
    requireCriteria: r.project.requireCriteria,
    toolTrace: r.project.toolTrace === true,
    gates: r.project.gates,
    users: r.users,
    templates: r.templates,
    milestones: r.milestones,
    labels: r.labels,
    ...(r.appTypes.length > 0 ? { appTypes: r.appTypes } : {}),
    ...(r.fields.length > 0 ? { fields: r.fields } : {}),
    definitionOfDone: r.definitionOfDone,
  };
}

/**
 * The credential fields of a register result (CONTRACT "Agent credentials"): `credential`, plus `agentSecret` and
 * `agentCredential` only when this call issued a secret.
 */
export function credentialFields(
  r: Pick<RegisterResult, 'agent' | 'credential' | 'secret'>,
): Pick<RegisterAgentResult, 'agentSecret' | 'agentCredential' | 'credential'> {
  return r.secret !== null
    ? { agentSecret: r.secret, agentCredential: agentCredentialOf(r.agent.id, r.secret), credential: r.credential }
    : { credential: r.credential };
}
