import {
  AgentAnswersQuery,
  agentCredentialOf,
  ListAgentsQuery,
  MarkMessagesReadInput,
  RegisterAgentInput,
  type RotateAgentSecretResult,
  StopAckInput,
  StopAgentInput,
  ToolCallStartInput,
  ToolCallsBatchInput,
  UpdateAgentInput,
} from '@awm/shared';
import { Hono } from 'hono';
import { ForbiddenError } from '../../errors.js';
import { controlOf } from '../../services/agents.js';
import { registerAgentResult, type Services } from '../../services/index.js';
import { actorFrom, verifyActingAgent } from '../actor.js';
import { canManageUsers } from '../auth.js';
import { parseBody, parseQuery } from '../validate.js';

export function agentRoutes(s: Services) {
  const app = new Hono();
  /** Removed agents (CONTRACT "Agent cleanup") only with `?includeRemoved=true`. */
  app.get('/', (c) => {
    const { includeRemoved } = parseQuery(c, ListAgentsQuery);
    return c.json(s.access.filterVisible(s.agents.list(undefined, { includeRemoved })));
  });
  /** Measured effort cost per agent, all time (CONTRACT "Agent effort"); the agent tree's branch costs. */
  app.get('/effort', (c) => c.json(s.access.filterVisible(s.agentCost.list())));
  /**
   * Register (plugin hooks): same input and result as the MCP register_agent tool; idempotent per name+project. The
   * agent's secret is issued / kept / withheld by the credentials the request presents (CONTRACT "Agent credentials").
   */
  app.post('/register', async (c) => {
    const input = await parseBody(c, RegisterAgentInput);
    return c.json(registerAgentResult(s.agents.register(input), input.protocolVersion));
  });
  /**
   * Issues a new secret for the agent (CONTRACT "Agent credentials": recovery); the old one stops working. Admin user
   * or the anonymous local owner only (403 otherwise); 404 unknown agent. The secret is returned once.
   */
  app.post('/:id/secret', (c) => {
    if (!canManageUsers()) throw new ForbiddenError('Forbidden: only an admin can issue an agent secret');
    const agentId = c.req.param('id');
    const agentSecret = s.agents.rotateSecret(agentId);
    const result: RotateAgentSecretResult = {
      agentId,
      agentSecret,
      agentCredential: agentCredentialOf(agentId, agentSecret),
    };
    return c.json(result);
  });
  /** One agent (CONTRACT "Agent pause and stop": the poll target of hooks and workers). 404 unknown agent. */
  app.get('/:id', (c) => c.json(s.agents.mustGet(c.req.param('id'))));
  /**
   * Sets or clears (`role: null`) the agent's role (CONTRACT "Agent roles"); attributed to the `x-awm-agent-id` agent,
   * else the UI. `paused: true` (optional `reason`) pauses the agent, `paused: false` resumes it (CONTRACT "Agent pause
   * and stop"; human only: 409 for an agent). 404 unknown agent, 400 invalid body.
   */
  app.patch('/:id', async (c) => {
    const { role, description, paused, reason } = await parseBody(c, UpdateAgentInput);
    const id = c.req.param('id');
    const actor = actorFrom(c, s);
    let agent = paused === undefined ? s.agents.mustGet(id) : s.agents.setPaused(id, paused, reason, actor);
    if (role !== undefined) agent = s.agents.updateRole(id, role, actor?.agentId);
    if (description !== undefined) agent = s.agents.updateDescription(id, description, actor?.agentId);
    return c.json(agent);
  });
  /** Asks the agent to stop (CONTRACT "Agent pause and stop"); human only (409 for an agent). Idempotent. */
  app.post('/:id/stop', async (c) => {
    const { reason } = await parseBody(c, StopAgentInput);
    return c.json(s.agents.requestStop(c.req.param('id'), reason, actorFrom(c, s)));
  });
  /** Cancels a pending stop request; human only. */
  app.delete('/:id/stop', (c) => c.json(s.agents.cancelStop(c.req.param('id'), actorFrom(c, s))));
  /** The agent confirms a stop request (plugin Stop hook, worker): clears it and records the released tasks. */
  app.post('/:id/stop-ack', async (c) => {
    verifyActingAgent(c, s, c.req.param('id'));
    const { releasedTaskIds } = await parseBody(c, StopAckInput);
    s.agents.ackStop(c.req.param('id'), releasedTaskIds);
    return c.body(null, 204);
  });
  /**
   * Heartbeat (plugin hooks): refreshes lastSeenAt and resumes a stale agent; restores a removed one only while it
   * holds an open task (CONTRACT "Agent cleanup"). Answers the agent's `AgentControl` (CONTRACT "Agent pause and
   * stop"). 404 for unknown ids.
   */
  app.post('/:id/heartbeat', (c) => {
    verifyActingAgent(c, s, c.req.param('id'));
    return c.json(controlOf(s.agents.heartbeat(c.req.param('id'))));
  });
  /**
   * Tool-call trace (CONTRACT "Tool-call trace"): a batch of the agent's finished tool calls from the plugin's
   * PostToolUse hook, kept in memory (last 50 per agent). Acting-agent check like other hook writes; a project with
   * `toolTrace` off answers `accepted: 0` and keeps nothing. 404 unknown agent, 400 invalid body.
   */
  app.post('/:id/tool-calls', async (c) => {
    verifyActingAgent(c, s, c.req.param('id'));
    const { calls } = await parseBody(c, ToolCallsBatchInput);
    return c.json(s.toolCalls.add(c.req.param('id'), calls));
  });
  /** A tool call has started (PreToolUse, CONTRACT "Tool-call trace"). 404 unknown agent, 400 invalid body. */
  app.post('/:id/tool-calls/start', async (c) => {
    verifyActingAgent(c, s, c.req.param('id'));
    return c.json(s.toolCalls.start(c.req.param('id'), await parseBody(c, ToolCallStartInput)));
  });
  /** The session stopped: none of the agent's calls is running any more (Stop hook). 404 unknown agent. */
  app.delete('/:id/tool-calls/running', (c) => {
    verifyActingAgent(c, s, c.req.param('id'));
    s.toolCalls.clearRunning(c.req.param('id'));
    return c.body(null, 204);
  });
  /** The agent's buffered tool calls, newest first (CONTRACT "Tool-call trace"). 404 unknown agent. */
  app.get('/:id/tool-calls', (c) => c.json(s.toolCalls.list(c.req.param('id'))));
  /** Inbox summary for hooks: unread counts per kind and newest unread messages. Does not mark anything read. */
  app.get('/:id/inbox', (c) => c.json(s.messages.inbox(c.req.param('id'))));
  /**
   * Answers to the agent's questions since `since` (plugin hooks deliver them into the context, CONTRACT
   * "Questions"). Read-only. 404 unknown agent.
   */
  app.get('/:id/answers', (c) => {
    const { since } = parseQuery(c, AgentAnswersQuery);
    s.agents.mustGet(c.req.param('id'));
    return c.json(s.questions.listAnsweredBy(c.req.param('id'), since));
  });
  /**
   * Marks the agent's messages read (CONTRACT "Messages"): up to `upTo` (message id) or everything visible. The body
   * is optional (empty = everything). 404 unknown agent / message, 400 invalid body.
   */
  app.post('/:id/inbox/read', async (c) => {
    verifyActingAgent(c, s, c.req.param('id'));
    const raw = await c.req.text();
    const body = raw.trim() === '' ? {} : await parseBody(c, MarkMessagesReadInput.omit({ agentId: true }));
    return c.json(s.messages.markRead({ agentId: c.req.param('id'), upTo: body.upTo }));
  });
  return app;
}
