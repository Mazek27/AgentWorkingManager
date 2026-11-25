import {
  AGENT_STALE_AFTER_MS,
  type Agent,
  type AgentControl,
  type AgentCredentialState,
  type AgentRef,
  type AgentRole,
  AWM_PROTOCOL_VERSION,
  DEFAULT_AGENT_CLEANUP,
  type DodItem,
  type FieldBrief,
  type HandoffBrief,
  isAgentStale,
  isTaskClaimableBy,
  NOT_ORPHANABLE_STATUSES,
  PRIORITIES,
  type Project,
  type ProjectDecisionsShort,
  type ProjectNotesShort,
  type ProtocolStatus,
  plainAgentId,
  protocolStatus,
  REGISTER_HANDOFF_LIMIT,
  type RegisterAgentInput,
  type Status,
  type TaskWithCounts,
} from '@awm/shared';
import { and, desc, eq, isNull, lt, notInArray } from 'drizzle-orm';
import { agentSecrets, agents, projects, tasks } from '../db/schema.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { logger } from '../log.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import {
  generateAgentSecret,
  hashAgentSecret,
  presentedAgentCredentials,
  presentsValidSecret,
} from './agent-credentials.js';
import { type Actor, isAgentActor, type ServiceContext } from './context.js';
import { liveAgentsOf, seedReadCursor, unreadCountFor } from './message-queries.js';
import type { ProjectsService } from './projects.js';
import { currentUser } from './request-user.js';
import { emitTaskChanged } from './task-events.js';
import {
  activeUserNames,
  appTypeNamesOf,
  fieldBriefsOf,
  labelNamesOf,
  milestoneNamesOf,
  notesAndDecisionsShort,
  recentHandoffs,
  tasksInProject,
  templateNamesOf,
} from './task-queries.js';

/** The error text when an agent writes to a task of another project (CONTRACT "Project scoping of agent writes"). */
export const agentProjectMismatch = (projectName: string): string =>
  `Agent belongs to another project: the task is in project "${projectName}"; call register_agent with project "${projectName}" and pass that agentId`;

export const AGENT_EVENT_THROTTLE_MS = 10_000;

/** Stable sort by priority (p0 first); tasks of equal priority keep their order (board order from tasksInProject). */
const byPriority = (list: TaskWithCounts[]): TaskWithCounts[] =>
  [...list].sort((a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority));

export interface RegisterResult {
  agent: Agent;
  project: Project;
  /** Open tasks this agent may claim (see isTaskClaimableBy); its own tasks first, then by priority, then position. */
  claimableTasks: TaskWithCounts[];
  /** Open tasks not in claimableTasks: blocked, or held by a live other agent. */
  otherOpenCount: number;
  /** Unread project messages for this agent (CONTRACT "Messages"). */
  unreadMessages: number;
  /** Other live agents of the project (AGENT_LIVE_WINDOW_MS), newest-seen first. */
  liveAgents: AgentRef[];
  /** Latest handoffs in the project (REGISTER_HANDOFF_LIMIT, newest first, truncated). */
  recentHandoffs: HandoffBrief[];
  /** Short form of the project's notes; null when there are none. Shares PROJECT_NOTES_SHORT_MAX with `decisions`. */
  projectNotes: ProjectNotesShort | null;
  /** Short form of the accepted decisions, newest first (shortenNotesAndDecisions); null when there are none. */
  decisions: ProjectDecisionsShort | null;
  /** Names of the project's task templates, sorted (pass one as create_task `template`). */
  templates: string[];
  /** Names of the project's milestones, sorted (pass one as create_task / list_tasks `milestone`). */
  milestones: string[];
  /** Names of the project's labels, sorted case-insensitively (pass them as create_task / update_task `labels`). */
  labels: string[];
  /** Names of the project's app types, sorted case-insensitively (pass one as create_task / update_task `appType`). */
  appTypes: string[];
  /** The project's live custom fields in position order (CONTRACT "Custom fields"). */
  fields: FieldBrief[];
  /** The project's Definition of Done ([] = none). */
  definitionOfDone: DodItem[];
  /** Names of the active users, sorted (pass one as ask_human `toUser`). */
  users: string[];
  /** The server's protocol version (AWM_PROTOCOL_VERSION). */
  protocolVersion: number;
  /** How the client's declared protocol compares to the server's. */
  protocolStatus: ProtocolStatus;
  /** What this registration did with the agent's secret (CONTRACT "Agent credentials"). */
  credential: AgentCredentialState;
  /** The new secret when `credential` is `issued` (returned once, never stored in clear), else null. */
  secret: string | null;
}

export interface RegisterOptions {
  /**
   * Whether a live existing agent without proof may still get a new secret (default: only a stale or removed one);
   * e.g. a worker slot whose process reported its exit.
   */
  canRotate?: (agent: Agent) => boolean;
}

/** Result of one stale sweep: the agents marked stale and their open tasks that became orphaned. */
export interface SweepResult {
  agentIds: string[];
  taskIds: string[];
}

/** Result of one cleanup sweep (CONTRACT "Agent cleanup"): the agents removed for being idle. */
export interface CleanupSweepResult {
  agentIds: string[];
}

export interface AgentsConfig {
  /**
   * Stale threshold in ms (default AGENT_STALE_AFTER_MS), used by the sweep and by the claim rule.
   * `<= 0` disables time-based staleness: the sweep does nothing; agents already marked stay stale
   * until their next call.
   */
  staleAfterMs?: number | (() => number);
  /**
   * Inbox backlog window in minutes (default DEFAULT_INBOX_BACKLOG_MINUTES): a brand-new agent sees only messages
   * created within this window as unread, older ones are read. `0` = no backlog (every existing message is read).
   */
  inboxBacklogMinutes?: number;
  /**
   * Silence in ms after which an existing agent re-registering without proof gets a new secret (default
   * AGENT_SECRET_ROTATE_AFTER_MS, CONTRACT "Agent credentials"); `<= 0` = never on silence alone.
   */
  secretRotateAfterMs?: number;
}

export const DEFAULT_INBOX_BACKLOG_MINUTES = 60;

/**
 * Default silence (`lastSeenAt` age) after which a register call without proof rotates an agent's secret: 60 min.
 * Independent of the stale and removed marks, which live sessions get too (a parent waiting on a long subagent, the
 * idle cleanup, the cleanup after its last task is done), so those never cost a live session its secret.
 */
export const AGENT_SECRET_ROTATE_AFTER_MS = 60 * 60 * 1000;

/** `AWM_INBOX_BACKLOG_MINUTES` (`0` = no backlog; default 60). Invalid values warn and fall back to 60. */
export function inboxBacklogMinutes(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return DEFAULT_INBOX_BACKLOG_MINUTES;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes < 0) {
    logger('agents').warn(
      `ignoring AWM_INBOX_BACKLOG_MINUTES=${value} (not a number >= 0); using ${DEFAULT_INBOX_BACKLOG_MINUTES}`,
    );
    return DEFAULT_INBOX_BACKLOG_MINUTES;
  }
  return minutes;
}

export type AgentsService = ReturnType<typeof createAgentsService>;

/**
 * Called by `sweepStale` for each agent it just marked stale, inside the sweep's transaction (e.g. the workers
 * service abandons the agent's open runs: the lease, CONTRACT "Workers"). `staleAt` = the mark's ISO time.
 */
export type AgentStaleHook = (agent: Agent, staleAt: string) => void;

/** The pause / stop state of `agent` (CONTRACT "Agent pause and stop"). */
export const controlOf = (agent: Agent): AgentControl => ({
  paused: agent.pausedAt !== null,
  pauseReason: agent.pauseReason,
  pausedBy: agent.pausedBy,
  pausedAt: agent.pausedAt,
  stopRequested: agent.stopRequestedAt !== null,
  stopReason: agent.stopReason,
  stopRequestedAt: agent.stopRequestedAt,
});

/** A subagent name the AWM plugin builds: `<parent agent name>/sub-<8 chars of Claude Code's agent_id>`. */
const SUBAGENT_NAME_RE = /^(.+)\/sub-[A-Za-z0-9_-]{8}$/;
/** How far resolveParent walks up a parent chain looking for a cycle. */
const PARENT_DEPTH_MAX = 64;

export function createAgentsService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; projects: ProjectsService },
  config: AgentsConfig = {},
) {
  const { db } = ctx;
  const lastEmitAt = new Map<string, number>();
  const staleHooks: AgentStaleHook[] = [];
  const configuredStale = config.staleAfterMs ?? AGENT_STALE_AFTER_MS;
  // A function is re-read on every use (runtime setting, CONTRACT "Server config").
  const staleAfter = typeof configuredStale === 'function' ? configuredStale : () => configuredStale;
  const inboxBacklogMs = (config.inboxBacklogMinutes ?? DEFAULT_INBOX_BACKLOG_MINUTES) * 60_000;
  const secretRotateAfterMs = config.secretRotateAfterMs ?? AGENT_SECRET_ROTATE_AFTER_MS;
  /** Silent (no call, no heartbeat) for longer than the rotation threshold. */
  const silentForRotation = (agent: Agent, nowMs: number): boolean =>
    secretRotateAfterMs > 0 && nowMs - Date.parse(agent.lastSeenAt) > secretRotateAfterMs;

  const get = (id: string): Agent | null => db.select().from(agents).where(eq(agents.id, id)).get() ?? null;

  /** The stored sha256 hex of the agent's secret; null = none issued (legacy agent) or unknown agent. */
  const secretHashOf = (id: string): string | null =>
    db.select({ secretHash: agentSecrets.secretHash }).from(agentSecrets).where(eq(agentSecrets.id, id)).get()
      ?.secretHash ?? null;

  /** Issues a new secret for the agent (the old one stops working); returns it in clear, once. */
  const issueSecret = (id: string): string => {
    const secret = generateAgentSecret();
    db.update(agentSecrets)
      .set({ secretHash: hashAgentSecret(secret) })
      .where(eq(agentSecrets.id, id))
      .run();
    return secret;
  };

  /**
   * Ids of the agent's open tasks: not done and not waiting for the human's review (those can be orphaned and are the
   * agent's "open work" for the agent cleanup; CONTRACT "Review gate"); read directly to avoid a dependency on the
   * tasks service.
   */
  const openTasks = (agentId: string): { id: string; status: Status }[] =>
    db
      .select({ id: tasks.id, status: tasks.status })
      .from(tasks)
      .where(
        and(
          eq(tasks.assignedAgentId, agentId),
          notInArray(tasks.status, [...NOT_ORPHANABLE_STATUSES]),
          isNull(tasks.deletedAt),
        ),
      )
      .all();
  const openTaskIds = (agentId: string): string[] => openTasks(agentId).map((r) => r.id);

  /** Queues `task.changed` (with the task's status) for each open task of the agent (their `orphaned` flag flipped). */
  const emitOpenTasks = (agent: Agent) => {
    for (const t of openTasks(agent.id)) emitTaskChanged(ctx, agent.projectId, t.id, t.status);
  };

  /**
   * The parent to store on registration (CONTRACT "Agent parent"): the given `parentAgentId` (a plain id or a credential),
   * which must be another agent of the project and not one of `selfId`'s descendants (InvalidInputError otherwise);
   * without one, the agent named like the `<parent name>/sub-<8 chars>` prefix of `name`, when it exists (older plugins).
   */
  const resolveParent = (
    projectId: string,
    selfId: string | null,
    name: string,
    given: string | undefined,
  ): string | null => {
    if (given === undefined) {
      const m = SUBAGENT_NAME_RE.exec(name);
      if (!m) return null;
      const parent = db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.projectId, projectId), eq(agents.name, m[1] as string)))
        .get();
      return parent && parent.id !== selfId ? parent.id : null;
    }
    const parentId = plainAgentId(given);
    const parent = get(parentId);
    if (!parent || parent.projectId !== projectId)
      throw new InvalidInputError(`parentAgentId ${parentId} is not an agent of this project`);
    // Walks up from the parent: reaching the agent itself would close a cycle (bounded against corrupt chains).
    let cur: Agent | null = parent;
    for (let depth = 0; cur && depth < PARENT_DEPTH_MAX; depth++) {
      if (cur.id === selfId) throw new InvalidInputError('parentAgentId would make the agent its own ancestor');
      cur = cur.parentAgentId ? get(cur.parentAgentId) : null;
    }
    return parent.id;
  };

  /** Queues `agent.changed` at most once per AGENT_EVENT_THROTTLE_MS per agent. */
  const emitThrottled = (agent: Agent) => {
    const t = Date.now();
    if (t - (lastEmitAt.get(agent.id) ?? -Infinity) >= AGENT_EVENT_THROTTLE_MS) {
      lastEmitAt.set(agent.id, t);
      ctx.emit({ type: 'agent.changed', projectId: agent.projectId });
    }
  };

  /** Records `agent.restored {name, removedSince}` for `agent` (just un-removed; `removedSince` = the old mark). */
  const recordRestored = (agent: Agent, removedSince: string) =>
    deps.activity.record({
      projectId: agent.projectId,
      agentId: agent.id,
      type: 'agent.restored',
      payload: { name: agent.name, removedSince },
    });

  /**
   * Restores a removed agent that holds open work (at least one open task; CONTRACT "Agent cleanup"): clears
   * `removedAt`, records `agent.restored` and emits `agent.changed`. Runs inside `ctx.mutate`. No-op (false) for an
   * unknown or listed agent, or one without open tasks.
   */
  const restoreIfWorking = (agentId: string): boolean => {
    const cur = get(agentId);
    if (!cur || cur.removedAt === null || openTaskIds(agentId).length === 0) return false;
    const agent = db.update(agents).set({ removedAt: null }).where(eq(agents.id, agentId)).returning().get();
    recordRestored(agent, cur.removedAt);
    lastEmitAt.set(agent.id, Date.now());
    ctx.emit({ type: 'agent.changed', projectId: agent.projectId });
    return true;
  };

  /**
   * Slow path of touch, for an agent that is marked stale or removed (or unknown): clears `staleAt`, records
   * `agent.resumed` and emits `agent.changed` + `task.changed` for its open tasks when it was stale; restores it
   * when it was removed and holds open work (`restoreIfWorking`). A removed agent without open tasks only gets its
   * `lastSeenAt` bumped (throttled `agent.changed`). Null for unknown ids.
   */
  const resume = (agentId: string): Agent | null =>
    ctx.mutate(() => {
      const cur = get(agentId);
      if (!cur) return null;
      let agent = db
        .update(agents)
        .set({ lastSeenAt: now(), staleAt: null })
        .where(eq(agents.id, agentId))
        .returning()
        .get();
      if (cur.staleAt) {
        deps.activity.record({
          projectId: agent.projectId,
          agentId: agent.id,
          type: 'agent.resumed',
          payload: { name: agent.name, staleSince: cur.staleAt },
        });
        emitOpenTasks(agent);
        lastEmitAt.set(agent.id, Date.now());
        ctx.emit({ type: 'agent.changed', projectId: agent.projectId });
      }
      if (restoreIfWorking(agentId)) agent = get(agentId)!;
      else if (!cur.staleAt) emitThrottled(agent);
      return agent;
    });

  /**
   * Bumps lastSeenAt (the agent's heartbeat; every agent call, the heartbeat route included). Emits `agent.changed`
   * at most once per AGENT_EVENT_THROTTLE_MS per agent. A stale agent is resumed, and a removed one is restored only
   * while it holds open work (see `resume`; not throttled). Returns null (does not throw) for unknown ids so a stale
   * actor never fails a mutation.
   */
  const touch = (agentId: string): Agent | null => {
    const agent = db
      .update(agents)
      .set({ lastSeenAt: now() })
      .where(and(eq(agents.id, agentId), isNull(agents.staleAt), isNull(agents.removedAt)))
      .returning()
      .get();
    if (!agent) return resume(agentId);
    emitThrottled(agent);
    return agent;
  };

  /** Pause / stop are human decisions (CONTRACT "Agent pause and stop"): an agent actor gets a ConflictError. */
  const assertHuman = (actor: Actor) => {
    if (isAgentActor(actor)) throw new ConflictError('Only a human can pause or stop an agent');
  };

  /** After a pause / stop change: `agent.changed` plus `task.changed` for its open tasks (the task aside shows it). */
  const emitControlChange = (agent: Agent) => {
    lastEmitAt.set(agent.id, Date.now());
    ctx.emit({ type: 'agent.changed', projectId: agent.projectId });
    emitOpenTasks(agent);
  };

  return {
    /**
     * Registers or refreshes the agent (idempotent per name + project). Credentials (CONTRACT "Agent credentials"): a
     * new agent, or one without a secret (legacy), gets one (`issued`); an existing agent whose valid secret the
     * request presents keeps it (`kept`); without proof an agent silent for longer than `secretRotateAfterMs` (or one
     * `canRotate` allows) gets a new one, the old one stops working (`issued`); otherwise it keeps its secret and none
     * is returned (`withheld`), also when it is marked stale or removed (a live session waiting on a subagent).
     */
    register(input: RegisterAgentInput, opts: RegisterOptions = {}): RegisterResult {
      const status = protocolStatus(input.protocolVersion);
      const { agent, project, credential, secret } = ctx.mutate(() => {
        const project = deps.projects.resolveProject({
          name: input.project,
          ...(input.rootPath ? { rootPath: input.rootPath } : {}),
          repoUrl: input.repoUrl,
        });
        const ts = now();
        const existing = db
          .select()
          .from(agents)
          .where(and(eq(agents.projectId, project.id), eq(agents.name, input.name)))
          .get();
        // Decided before the row is refreshed (that clears staleAt / removedAt).
        let credential: AgentCredentialState = 'issued';
        if (existing) {
          const hash = secretHashOf(existing.id);
          if (hash !== null) {
            if (presentsValidSecret(presentedAgentCredentials(), existing.id, hash)) credential = 'kept';
            else {
              const rotatable = silentForRotation(existing, Date.now()) || (opts.canRotate?.(existing) ?? false);
              credential = rotatable ? 'issued' : 'withheld';
            }
          }
        }
        // Set while none is stored (an idempotent re-registration never moves an agent to another parent).
        const parentAgentId =
          existing?.parentAgentId ?? resolveParent(project.id, existing?.id ?? null, input.name, input.parentAgentId);
        const agent = existing
          ? db
              .update(agents)
              .set({
                parentAgentId,
                lastSeenAt: ts,
                staleAt: null,
                removedAt: null,
                // A pause and a pending stop request both survive re-registering (CONTRACT "Agent pause and stop").
                sessionLabel: input.sessionLabel ?? existing.sessionLabel,
                // absent = keep, null = clear (CONTRACT "Agent roles")
                role: input.role === undefined ? existing.role : input.role,
              })
              .where(eq(agents.id, existing.id))
              .returning()
              .get()
          : db
              .insert(agents)
              .values({
                id: newId(),
                name: input.name,
                projectId: project.id,
                sessionLabel: input.sessionLabel ?? null,
                role: input.role ?? null,
                parentAgentId,
                registeredAt: ts,
                lastSeenAt: ts,
              })
              .returning()
              .get();
        // A brand-new agent starts with a read cursor: only the last `inboxBacklogMinutes` of messages are unread.
        if (!existing) seedReadCursor(db, agent.id, project.id, new Date(Date.now() - inboxBacklogMs).toISOString());
        deps.activity.record(
          {
            projectId: project.id,
            agentId: agent.id,
            type: 'agent.registered',
            payload: {
              name: agent.name,
              clientProtocol: input.protocolVersion ?? null,
              protocolStatus: status,
              ...(agent.role ? { role: agent.role } : {}),
            },
          },
          { isNew: !existing },
        );
        // Registering always restores a removed agent (with or without open work).
        if (existing?.removedAt) recordRestored(agent, existing.removedAt);
        ctx.emit({ type: 'agent.changed', projectId: project.id });
        // Re-registering un-marks a stale agent: its open tasks are no longer orphaned.
        if (existing?.staleAt) emitOpenTasks(agent);
        const secret = credential === 'issued' ? issueSecret(agent.id) : null;
        return { agent, project, credential, secret };
      });
      lastEmitAt.set(agent.id, Date.now());
      const open = tasksInProject(db, project.id, ['todo', 'in_progress', 'blocked']);
      const t = Date.now();
      const claimable = open.filter((task) => isTaskClaimableBy(task, agent.id, t, staleAfter()));
      const own = byPriority(claimable.filter((task) => task.assignedAgentId === agent.id));
      const others = byPriority(claimable.filter((task) => task.assignedAgentId !== agent.id));
      // Notes and accepted decisions share one PROJECT_NOTES_SHORT_MAX budget (CONTRACT "Decision log").
      const notes = deps.projects.getNotes(project.id);
      const { lines: decisionLines, short } = notesAndDecisionsShort(db, project.id, notes.notes);
      return {
        agent,
        project,
        claimableTasks: [...own, ...others],
        otherOpenCount: open.length - claimable.length,
        unreadMessages: unreadCountFor(db, agent),
        liveAgents: liveAgentsOf(db, project.id, agent.id, t),
        recentHandoffs: recentHandoffs(db, project.id, REGISTER_HANDOFF_LIMIT),
        projectNotes: short.notes ? { ...short.notes, version: notes.version } : null,
        decisions: short.decisions ? { ...short.decisions, count: decisionLines.length } : null,
        templates: templateNamesOf(db, project.id),
        milestones: milestoneNamesOf(db, project.id),
        labels: labelNamesOf(db, project.id),
        appTypes: appTypeNamesOf(db, project.id),
        fields: fieldBriefsOf(db, project.id),
        definitionOfDone: project.definitionOfDone,
        users: activeUserNames(db),
        protocolVersion: AWM_PROTOCOL_VERSION,
        protocolStatus: status,
        credential,
        secret,
      };
    },

    secretHashOf,

    /**
     * `POST /api/agents/:id/secret` (CONTRACT "Agent credentials"): issues a new secret for the agent (recovery); the
     * old one stops working. Returns it in clear, once. NotFoundError for an unknown agent.
     */
    rotateSecret(agentId: string): string {
      return ctx.mutate(() => {
        if (!get(agentId)) throw new NotFoundError('Agent', agentId);
        return issueSecret(agentId);
      });
    },

    touch,

    /**
     * Restores the agent when it is removed and now holds open work (CONTRACT "Agent cleanup"); the tasks service calls
     * it inside the mutation that gave the agent a task (claim, create with agentId, assignment, reopening from done).
     */
    restoreIfWorking,

    /**
     * `PATCH /api/agents/:id` (CONTRACT "Agent roles"): sets or clears (`null`) the agent's role. A change records
     * `agent.role_changed {agentId, name, from, to}` (attributed to `actorAgentId`, else the human) and emits
     * `agent.changed`; the same role is a no-op (no write, no event). Does not touch `lastSeenAt`. NotFoundError for
     * an unknown agent.
     */
    updateRole(agentId: string, role: AgentRole | null, actorAgentId?: string): Agent {
      return ctx.mutate(() => {
        const cur = get(agentId);
        if (!cur) throw new NotFoundError('Agent', agentId);
        if (cur.role === role) return cur;
        const agent = db.update(agents).set({ role }).where(eq(agents.id, agentId)).returning().get();
        deps.activity.record({
          projectId: agent.projectId,
          agentId: actorAgentId ?? null,
          type: 'agent.role_changed',
          payload: { agentId: agent.id, name: agent.name, from: cur.role, to: role },
        });
        lastEmitAt.set(agent.id, Date.now());
        ctx.emit({ type: 'agent.changed', projectId: agent.projectId });
        return agent;
      });
    },

    /**
     * `set_agent_description` / `PATCH /api/agents/:id` (CONTRACT "Agent description"): sets or clears (`null`) what the
     * agent says it is doing. A change records `agent.description_changed {agentId, name, to}` and emits `agent.changed`;
     * the same text is a no-op. NotFoundError for an unknown agent.
     */
    updateDescription(agentId: string, description: string | null, actorAgentId?: string): Agent {
      return ctx.mutate(() => {
        const cur = get(agentId);
        if (!cur) throw new NotFoundError('Agent', agentId);
        if (cur.description === description) return cur;
        const agent = db.update(agents).set({ description }).where(eq(agents.id, agentId)).returning().get();
        deps.activity.record({
          projectId: agent.projectId,
          agentId: actorAgentId ?? null,
          type: 'agent.description_changed',
          payload: { agentId: agent.id, name: agent.name, to: description },
        });
        lastEmitAt.set(agent.id, Date.now());
        ctx.emit({ type: 'agent.changed', projectId: agent.projectId });
        return agent;
      });
    },

    /** The agent's pause / stop state (CONTRACT "Agent pause and stop"): heartbeat body, MCP `agentControl`. */
    controlOf,

    /**
     * Throws ConflictError when the agent belongs to a project other than `projectId` (CONTRACT "Project scoping of
     * agent writes"): claim_task and every task write over MCP refuse an agent of another project with this text.
     * NotFoundError for an unknown agent.
     */
    assertInProject(agentId: string, projectId: string): void {
      const agent = get(agentId);
      if (!agent) throw new NotFoundError('Agent', agentId);
      if (agent.projectId === projectId) return;
      const name = db.select({ name: projects.name }).from(projects).where(eq(projects.id, projectId)).get()?.name;
      throw new ConflictError(agentProjectMismatch(name ?? projectId));
    },

    /**
     * Throws ConflictError when the agent is paused or has a stop request (CONTRACT "Agent pause and stop"): claiming
     * and assigning work to it are refused. NotFoundError for an unknown agent. Returns the agent.
     */
    assertAgentActive(agentId: string): Agent {
      const agent = get(agentId);
      if (!agent) throw new NotFoundError('Agent', agentId);
      if (agent.stopRequestedAt) {
        throw new ConflictError(
          `Agent ${agent.name} has a stop request${agent.stopReason ? `: ${agent.stopReason}` : ''}; hand your task back with release_task and close this turn`,
        );
      }
      if (agent.pausedAt) {
        throw new ConflictError(
          `Agent ${agent.name} is paused${agent.pausedBy ? ` by ${agent.pausedBy}` : ''}${agent.pauseReason ? `: ${agent.pauseReason}` : ''}; wait until a human resumes it`,
        );
      }
      return agent;
    },

    /**
     * `PATCH /api/agents/:id {paused}` (CONTRACT "Agent pause and stop"), human only: pauses (`pausedAt`,
     * `pauseReason`, `pausedBy` = the request's user name) or resumes the agent. Records `agent.paused
     * {agentId, name, reason}` / `agent.unpaused {agentId, name, pausedSince}` (attributed to the human) and emits
     * `agent.changed` (+ `task.changed` for its open tasks). The same state is a no-op (a new reason on a paused agent
     * is not a change). Does not touch `lastSeenAt`.
     */
    setPaused(agentId: string, paused: boolean, reason: string | null | undefined, actor: Actor): Agent {
      assertHuman(actor);
      return ctx.mutate(() => {
        const cur = get(agentId);
        if (!cur) throw new NotFoundError('Agent', agentId);
        if (paused === (cur.pausedAt !== null)) return cur;
        const agent = db
          .update(agents)
          .set(
            paused
              ? { pausedAt: now(), pauseReason: reason?.trim() || null, pausedBy: currentUser()?.name ?? null }
              : { pausedAt: null, pauseReason: null, pausedBy: null },
          )
          .where(eq(agents.id, agentId))
          .returning()
          .get();
        deps.activity.record({
          projectId: agent.projectId,
          agentId: null,
          type: paused ? 'agent.paused' : 'agent.unpaused',
          payload: paused
            ? { agentId: agent.id, name: agent.name, reason: agent.pauseReason }
            : { agentId: agent.id, name: agent.name, pausedSince: cur.pausedAt },
        });
        emitControlChange(agent);
        return agent;
      });
    },

    /**
     * `POST /api/agents/:id/stop` (CONTRACT "Agent pause and stop"), human only: asks the agent to release its task
     * and end its turn (`stopRequestedAt`, `stopReason`). Records `agent.stop_requested {agentId, name, reason}` and
     * emits like setPaused. Idempotent: a pending request keeps its first time and reason.
     */
    requestStop(agentId: string, reason: string | null | undefined, actor: Actor): Agent {
      assertHuman(actor);
      return ctx.mutate(() => {
        const cur = get(agentId);
        if (!cur) throw new NotFoundError('Agent', agentId);
        if (cur.stopRequestedAt) return cur;
        const agent = db
          .update(agents)
          .set({ stopRequestedAt: now(), stopReason: reason?.trim() || null })
          .where(eq(agents.id, agentId))
          .returning()
          .get();
        deps.activity.record({
          projectId: agent.projectId,
          agentId: null,
          type: 'agent.stop_requested',
          payload: { agentId: agent.id, name: agent.name, reason: agent.stopReason },
        });
        emitControlChange(agent);
        return agent;
      });
    },

    /** `DELETE /api/agents/:id/stop`, human only: cancels a pending stop request (`agent.stop_cancelled`); none = no-op. */
    cancelStop(agentId: string, actor: Actor): Agent {
      assertHuman(actor);
      return ctx.mutate(() => {
        const cur = get(agentId);
        if (!cur) throw new NotFoundError('Agent', agentId);
        if (!cur.stopRequestedAt) return cur;
        const agent = db
          .update(agents)
          .set({ stopRequestedAt: null, stopReason: null })
          .where(eq(agents.id, agentId))
          .returning()
          .get();
        deps.activity.record({
          projectId: agent.projectId,
          agentId: null,
          type: 'agent.stop_cancelled',
          payload: { agentId: agent.id, name: agent.name },
        });
        emitControlChange(agent);
        return agent;
      });
    },

    /**
     * `POST /api/agents/:id/stop-ack` (CONTRACT "Agent pause and stop"): the agent (plugin Stop hook, worker) confirms
     * it stopped. Clears the request and records `agent.stop_acknowledged {agentId, name, releasedTaskIds}`,
     * attributed to the agent. No pending request: no-op.
     */
    ackStop(agentId: string, releasedTaskIds: string[]): Agent {
      return ctx.mutate(() => {
        const cur = get(agentId);
        if (!cur) throw new NotFoundError('Agent', agentId);
        if (!cur.stopRequestedAt) return cur;
        const agent = db
          .update(agents)
          .set({ stopRequestedAt: null, stopReason: null })
          .where(eq(agents.id, agentId))
          .returning()
          .get();
        deps.activity.record({
          projectId: agent.projectId,
          agentId: agent.id,
          type: 'agent.stop_acknowledged',
          payload: { agentId: agent.id, name: agent.name, releasedTaskIds },
        });
        emitControlChange(agent);
        return agent;
      });
    },

    /** `POST /api/agents/:id/heartbeat`: touch, but NotFoundError for an unknown agent. */
    heartbeat(agentId: string): Agent {
      const agent = touch(agentId);
      if (!agent) throw new NotFoundError('Agent', agentId);
      return agent;
    },

    /**
     * Marks every agent silent for longer than `threshold` stale, once (agents already marked are
     * skipped), and records `agent.stale` plus one `task.orphaned` per open task of that agent, all
     * attributed to it. Emits `agent.changed` and `task.changed` after commit. Never changes a task's
     * status, assignee or `updatedAt`. Nothing to mark, or `threshold <= 0`: no writes, no events. Runs the
     * `onStale` hooks for each marked agent in the same transaction.
     */
    sweepStale(threshold: number = staleAfter(), nowMs: number = Date.now()): SweepResult {
      const result: SweepResult = { agentIds: [], taskIds: [] };
      if (threshold <= 0) return result;
      const cutoff = new Date(nowMs - threshold).toISOString();
      const staleAt = new Date(nowMs).toISOString();
      return ctx.mutate(() => {
        const marked = db
          .update(agents)
          .set({ staleAt })
          .where(and(isNull(agents.staleAt), lt(agents.lastSeenAt, cutoff)))
          .returning()
          .all();
        for (const agent of marked) {
          const open = openTasks(agent.id);
          const taskIds = open.map((t) => t.id);
          deps.activity.record({
            projectId: agent.projectId,
            agentId: agent.id,
            type: 'agent.stale',
            payload: { name: agent.name, lastSeenAt: agent.lastSeenAt, orphanedTaskCount: taskIds.length },
          });
          for (const hook of staleHooks) hook(agent, staleAt);
          for (const { id: taskId, status } of open) {
            deps.activity.record({
              projectId: agent.projectId,
              taskId,
              agentId: agent.id,
              type: 'task.orphaned',
              payload: { agentName: agent.name, lastSeenAt: agent.lastSeenAt },
            });
            emitTaskChanged(ctx, agent.projectId, taskId, status);
          }
          ctx.emit({ type: 'agent.changed', projectId: agent.projectId });
          result.agentIds.push(agent.id);
          result.taskIds.push(...taskIds);
        }
        return result;
      });
    },

    /**
     * Agent cleanup, idle trigger (CONTRACT "Agent cleanup"): in every project whose `agentCleanup.enabled` is set,
     * removes (sets `removedAt` on) the listed agents last seen more than `idleMinutes` ago, recording
     * `agent.removed {name, reason: 'idle', lastSeenAt, idleMinutes}` (attributed to the agent) and emitting
     * `agent.changed` per project. Nothing to remove: no writes, no events.
     */
    sweepRemoved(nowMs: number = Date.now()): CleanupSweepResult {
      const result: CleanupSweepResult = { agentIds: [] };
      const enabled = db
        .select({ id: projects.id, agentCleanup: projects.agentCleanup })
        .from(projects)
        .all()
        .filter((p) => p.agentCleanup.enabled);
      if (enabled.length === 0) return result;
      const removedAt = new Date(nowMs).toISOString();
      return ctx.mutate(() => {
        for (const { id: projectId, agentCleanup } of enabled) {
          const { idleMinutes } = agentCleanup;
          const cutoff = new Date(nowMs - idleMinutes * 60_000).toISOString();
          const removed = db
            .update(agents)
            .set({ removedAt })
            .where(and(eq(agents.projectId, projectId), isNull(agents.removedAt), lt(agents.lastSeenAt, cutoff)))
            .returning()
            .all();
          for (const agent of removed) {
            deps.activity.record({
              projectId,
              agentId: agent.id,
              type: 'agent.removed',
              payload: { name: agent.name, reason: 'idle', lastSeenAt: agent.lastSeenAt, idleMinutes },
            });
            result.agentIds.push(agent.id);
          }
          if (removed.length > 0) ctx.emit({ type: 'agent.changed', projectId });
        }
        return result;
      });
    },

    /**
     * Agent cleanup, task-done trigger (CONTRACT "Agent cleanup"); runs inside the `ctx.mutate` that moved `task` to
     * done. When the project's cleanup is enabled with `onTaskDone` and the task's assignee is listed and has no other
     * open (not done, not deleted) task, removes it, recording `agent.removed {name, reason: 'task_done', taskId}`
     * and emitting `agent.changed`. Returns whether the agent was removed.
     */
    removeAfterTaskDone(task: { id: string; projectId: string; assignedAgentId: string | null }): boolean {
      if (!task.assignedAgentId) return false;
      const cleanup =
        db.select({ agentCleanup: projects.agentCleanup }).from(projects).where(eq(projects.id, task.projectId)).get()
          ?.agentCleanup ?? DEFAULT_AGENT_CLEANUP;
      if (!cleanup.enabled || !cleanup.onTaskDone) return false;
      const agent = get(task.assignedAgentId);
      if (!agent || agent.removedAt !== null) return false;
      if (openTaskIds(agent.id).some((id) => id !== task.id)) return false;
      db.update(agents).set({ removedAt: now() }).where(eq(agents.id, agent.id)).run();
      deps.activity.record({
        projectId: agent.projectId,
        agentId: agent.id,
        type: 'agent.removed',
        payload: { name: agent.name, reason: 'task_done', taskId: task.id },
      });
      ctx.emit({ type: 'agent.changed', projectId: agent.projectId });
      return true;
    },

    /** Registers a hook `sweepStale` runs for each agent it marks stale (same transaction; see AgentStaleHook). */
    onStale(hook: AgentStaleHook): void {
      staleHooks.push(hook);
    },

    /** The configured stale threshold in ms (`<= 0` = time-based staleness off). */
    get staleAfterMs() {
      return staleAfter();
    },

    /** The configured secret rotation threshold in ms (`<= 0` = no rotation on silence). */
    secretRotateAfterMs,

    /** isAgentStale with the configured threshold: marked stale, or silent for longer than it. */
    isStale(agent: Pick<Agent, 'lastSeenAt' | 'staleAt'>, nowMs: number = Date.now()): boolean {
      return isAgentStale(agent, nowMs, staleAfter());
    },

    /** Newest-seen first. Removed agents (CONTRACT "Agent cleanup") only with `includeRemoved`. */
    list(projectId?: string, opts: { includeRemoved?: boolean } = {}): Agent[] {
      return db
        .select()
        .from(agents)
        .where(
          and(
            projectId ? eq(agents.projectId, projectId) : undefined,
            opts.includeRemoved ? undefined : isNull(agents.removedAt),
          ),
        )
        .orderBy(desc(agents.lastSeenAt))
        .all();
    },

    get,

    /**
     * Up to `limit` tasks the agent could claim now (same rule and order as register's claimableTasks: own first,
     * then priority, then position), minus `excludeTaskId`. For the claim_task "held by" answer.
     */
    nextReady(agentId: string, excludeTaskId: string, limit = 3): { id: string; key: string | null; title: string }[] {
      const agent = this.mustGet(agentId);
      const t = Date.now();
      const claimable = tasksInProject(db, agent.projectId, ['todo', 'in_progress', 'blocked']).filter(
        (task) => task.id !== excludeTaskId && isTaskClaimableBy(task, agentId, t, staleAfter()),
      );
      const own = byPriority(claimable.filter((task) => task.assignedAgentId === agentId));
      const others = byPriority(claimable.filter((task) => task.assignedAgentId !== agentId));
      return [...own, ...others]
        .slice(0, limit)
        .map((task) => ({ id: task.id, key: task.key ?? null, title: task.title }));
    },

    mustGet(id: string): Agent {
      const a = get(id);
      if (!a) throw new NotFoundError('Agent', id);
      return a;
    },
  };
}
