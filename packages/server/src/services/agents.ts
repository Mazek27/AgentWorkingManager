import { and, desc, eq } from 'drizzle-orm';
import {
  AWM_PROTOCOL_VERSION,
  isTaskClaimableBy,
  protocolStatus,
  type Agent,
  type Project,
  type ProtocolStatus,
  type RegisterAgentInput,
  type TaskWithCounts,
} from '@awm/shared';
import { agents } from '../db/schema.js';
import { NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';
import { tasksInProject } from './task-queries.js';

export const AGENT_EVENT_THROTTLE_MS = 10_000;

export interface RegisterResult {
  agent: Agent;
  project: Project;
  /** Open tasks this agent may claim (see isTaskClaimableBy); its own tasks first, then by position. */
  claimableTasks: TaskWithCounts[];
  /** Open tasks not in claimableTasks: blocked, or held by a live other agent. */
  otherOpenCount: number;
  /** The server's protocol version (AWM_PROTOCOL_VERSION). */
  protocolVersion: number;
  /** How the client's declared protocol compares to the server's. */
  protocolStatus: ProtocolStatus;
}

export type AgentsService = ReturnType<typeof createAgentsService>;

export function createAgentsService(ctx: ServiceContext, deps: { activity: ActivityService; projects: ProjectsService }) {
  const { db } = ctx;
  const lastEmitAt = new Map<string, number>();

  const get = (id: string): Agent | null => db.select().from(agents).where(eq(agents.id, id)).get() ?? null;

  return {
    register(input: RegisterAgentInput): RegisterResult {
      const status = protocolStatus(input.protocolVersion);
      const { agent, project } = ctx.mutate(() => {
        const project = deps.projects.getOrCreateByName(input.project, input.rootPath);
        const ts = now();
        const existing = db
          .select()
          .from(agents)
          .where(and(eq(agents.projectId, project.id), eq(agents.name, input.name)))
          .get();
        const agent = existing
          ? db
              .update(agents)
              .set({ lastSeenAt: ts, sessionLabel: input.sessionLabel ?? existing.sessionLabel })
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
                registeredAt: ts,
                lastSeenAt: ts,
              })
              .returning()
              .get();
        deps.activity.record({
          projectId: project.id,
          agentId: agent.id,
          type: 'agent.registered',
          payload: { name: agent.name, clientProtocol: input.protocolVersion ?? null, protocolStatus: status },
        });
        ctx.emit({ type: 'agent.changed', projectId: project.id });
        return { agent, project };
      });
      lastEmitAt.set(agent.id, Date.now());
      const open = tasksInProject(db, project.id, ['todo', 'in_progress', 'blocked']);
      const t = Date.now();
      const claimable = open.filter((task) => isTaskClaimableBy(task, agent.id, t));
      const own = claimable.filter((task) => task.assignedAgentId === agent.id);
      return {
        agent,
        project,
        claimableTasks: [...own, ...claimable.filter((task) => task.assignedAgentId !== agent.id)],
        otherOpenCount: open.length - claimable.length,
        protocolVersion: AWM_PROTOCOL_VERSION,
        protocolStatus: status,
      };
    },

    /**
     * Bumps lastSeenAt. Emits `agent.changed` at most once per AGENT_EVENT_THROTTLE_MS per agent.
     * Returns null (does not throw) for unknown ids so a stale actor never fails a mutation.
     */
    touch(agentId: string): Agent | null {
      const agent = db.update(agents).set({ lastSeenAt: now() }).where(eq(agents.id, agentId)).returning().get();
      if (!agent) return null;
      const t = Date.now();
      if (t - (lastEmitAt.get(agentId) ?? -Infinity) >= AGENT_EVENT_THROTTLE_MS) {
        lastEmitAt.set(agentId, t);
        ctx.emit({ type: 'agent.changed', projectId: agent.projectId });
      }
      return agent;
    },

    /** Newest-seen first. */
    list(projectId?: string): Agent[] {
      return db
        .select()
        .from(agents)
        .where(projectId ? eq(agents.projectId, projectId) : undefined)
        .orderBy(desc(agents.lastSeenAt))
        .all();
    },

    get,

    mustGet(id: string): Agent {
      const a = get(id);
      if (!a) throw new NotFoundError('Agent', id);
      return a;
    },
  };
}
