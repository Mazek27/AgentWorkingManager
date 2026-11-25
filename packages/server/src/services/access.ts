import type { ProjectAccess, ProjectMember, ProjectMemberRole, ProjectVisibility, UserMembership } from '@awm/shared';
import { parseTaskKey } from '@awm/shared';
import { and, eq } from 'drizzle-orm';
import { projectMembers, projects, users } from '../db/schema.js';
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError } from '../errors.js';
import { now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { Actor, ServiceContext } from './context.js';
import { currentUser, type RequestUser } from './request-user.js';

export type AccessService = ReturnType<typeof createAccessService>;

/**
 * Who asks (CONTRACT "Project access"): the request's named user, or null for an anonymous principal that passed the
 * auth guard (auth off, a loopback peer) and for in-process callers (CLI, sweeps, schedulers). null sees everything.
 */
export type Principal = RequestUser | null;

/** The set of project ids a principal sees: `'*'` = every project. */
export type VisibleProjects = '*' | Set<string>;

/** Resources addressed by id whose owning project decides access (the REST guard and the MCP args check). */
export type AccessKind =
  | 'project'
  | 'task'
  | 'subtask'
  | 'criterion'
  | 'question'
  | 'document'
  | 'decision'
  | 'label'
  | 'appType'
  | 'field'
  | 'milestone'
  | 'sprint'
  | 'schedule'
  | 'template'
  | 'webhook'
  | 'webhookDelivery'
  | 'agent'
  | 'workerRun'
  | 'view'
  | 'comment'
  | 'message';

/** Per kind: the `SELECT project_id` by id and the entity word of the handler's own NotFoundError (same 404 text). */
const SOURCES: Record<AccessKind, { sql: string; entity: string }> = {
  project: { sql: 'SELECT id FROM projects WHERE id = ?', entity: 'Project' },
  // Deleted tasks / subtasks included: restore and the trash routes address them by id.
  task: { sql: 'SELECT project_id FROM tasks WHERE id = ?', entity: 'Task' },
  subtask: {
    sql: 'SELECT t.project_id FROM subtasks s JOIN tasks t ON t.id = s.task_id WHERE s.id = ?',
    entity: 'Subtask',
  },
  criterion: {
    sql: 'SELECT t.project_id FROM task_criteria c JOIN tasks t ON t.id = c.task_id WHERE c.id = ?',
    entity: 'Criterion',
  },
  question: { sql: 'SELECT project_id FROM questions WHERE id = ?', entity: 'Question' },
  document: { sql: 'SELECT project_id FROM task_documents WHERE id = ?', entity: 'Document' },
  decision: { sql: 'SELECT project_id FROM decisions WHERE id = ?', entity: 'Decision' },
  label: { sql: 'SELECT project_id FROM labels WHERE id = ?', entity: 'Label' },
  appType: { sql: 'SELECT project_id FROM app_types WHERE id = ?', entity: 'App type' },
  field: { sql: 'SELECT project_id FROM custom_fields WHERE id = ?', entity: 'Field' },
  milestone: { sql: 'SELECT project_id FROM milestones WHERE id = ?', entity: 'Milestone' },
  sprint: { sql: 'SELECT project_id FROM sprints WHERE id = ?', entity: 'Sprint' },
  schedule: { sql: 'SELECT project_id FROM schedules WHERE id = ?', entity: 'Schedule' },
  template: { sql: 'SELECT project_id FROM task_templates WHERE id = ?', entity: 'Template' },
  webhook: { sql: 'SELECT project_id FROM webhooks WHERE id = ?', entity: 'Webhook' },
  webhookDelivery: { sql: 'SELECT project_id FROM webhook_deliveries WHERE id = ?', entity: 'Webhook delivery' },
  agent: { sql: 'SELECT project_id FROM agents WHERE id = ?', entity: 'Agent' },
  workerRun: { sql: 'SELECT project_id FROM worker_runs WHERE id = ?', entity: 'Worker run' },
  view: { sql: 'SELECT project_id FROM views WHERE id = ?', entity: 'View' },
  comment: {
    sql: 'SELECT t.project_id FROM task_comments c JOIN tasks t ON t.id = c.task_id WHERE c.id = ?',
    entity: 'Comment',
  },
  message: { sql: 'SELECT project_id FROM messages WHERE id = ?', entity: 'Message' },
};

export const ACCESS_KINDS = Object.keys(SOURCES) as AccessKind[];

/** Outside the principal's OAuth project scope (absent scope = every project). */
const outOfScope = (principal: RequestUser, projectId: string) =>
  principal.projectScope !== undefined && !principal.projectScope.includes(projectId);

/**
 * Whether `principal` sees `project` (CONTRACT "Project access"): anonymous and admins see every project (within a
 * token scope), everyone sees an open project, a restricted one needs a membership row.
 */
export function canSee(
  principal: Principal,
  project: { id: string; visibility: ProjectVisibility },
  memberRole: ProjectMemberRole | null,
): boolean {
  if (principal === null) return true;
  if (outOfScope(principal, project.id)) return false;
  if (principal.role === 'admin') return true;
  if (project.visibility === 'open') return true;
  return memberRole !== null;
}

/** Whether `principal` may change the project's visibility and members: anonymous, an admin or a project owner. */
export function canManage(
  principal: Principal,
  project: { id: string; visibility: ProjectVisibility },
  memberRole: ProjectMemberRole | null,
): boolean {
  if (!canSee(principal, project, memberRole)) return false;
  return principal === null || principal.role === 'admin' || memberRole === 'owner';
}

/** Whether `projectId` is in the visible set. */
export const isVisible = (visible: VisibleProjects, projectId: string): boolean =>
  visible === '*' || visible.has(projectId);

export const MANAGE_FORBIDDEN = 'Forbidden: only a project owner or an admin can manage access';
export const RESTRICTED_NEEDS_OWNER = 'A restricted project needs at least one owner; add one first';
export const LAST_OWNER = 'A restricted project needs at least one owner';

/**
 * Per-project access (CONTRACT "Project access"): project visibility (`open` | `restricted`) and members (owner |
 * member) on top of the instance-wide users. The single source of the rules; the REST guard, the WebSocket filter,
 * the MCP args check, the cross-project reads and Web Push only call it. Every principal argument defaults to the
 * request's user (`currentUser()`). Hidden resources answer the same NotFoundError as an unknown id.
 */
export function createAccessService(ctx: ServiceContext, deps: { activity: ActivityService }) {
  const { db } = ctx;
  const sqlite = db.$client;
  const stmts = new Map<AccessKind, ReturnType<typeof sqlite.prepare>>();
  const stmt = (kind: AccessKind) => {
    let s = stmts.get(kind);
    if (!s) {
      s = sqlite.prepare(SOURCES[kind].sql).pluck();
      stmts.set(kind, s);
    }
    return s;
  };

  const who = (principal: Principal | undefined): Principal => (principal === undefined ? currentUser() : principal);

  const projectRow = (projectId: string) =>
    db
      .select({ id: projects.id, name: projects.name, visibility: projects.visibility })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get();

  const memberRow = (projectId: string, userId: string) =>
    db
      .select()
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)))
      .get();

  const roleOf = (principal: Principal, projectId: string): ProjectMemberRole | null =>
    principal ? (memberRow(projectId, principal.id)?.role ?? null) : null;

  const byTaskKey = sqlite
    .prepare(
      'SELECT t.project_id FROM tasks t JOIN projects p ON p.id = t.project_id WHERE p.key = ? COLLATE NOCASE AND t.number = ?',
    )
    .pluck();

  /** The owning project of a resource; null when the id is unknown. A task may also be named by its key (`AWM-12`). */
  function projectOf(kind: AccessKind, id: string): string | null {
    const found = (stmt(kind).get(id) as string | undefined) ?? null;
    if (found !== null || kind !== 'task') return found;
    const key = parseTaskKey(id);
    return key ? ((byTaskKey.get(key.projectKey, key.number) as string | undefined) ?? null) : null;
  }

  /** Whether the principal sees the project; false for an unknown project. */
  function canSeeProject(projectId: string, principal?: Principal): boolean {
    const p = who(principal);
    const project = projectRow(projectId);
    if (!project) return false;
    return canSee(p, project, roleOf(p, projectId));
  }

  /** `'*'` for anonymous / an unscoped admin; else the open projects plus the restricted ones with a row (∩ scope). */
  function visibleProjectIds(principal?: Principal): VisibleProjects {
    const p = who(principal);
    if (p === null) return '*';
    if (p.role === 'admin') return p.projectScope === undefined ? '*' : new Set(p.projectScope);
    const ids = sqlite
      .prepare(
        `SELECT id FROM projects WHERE visibility = 'open' OR id IN (SELECT project_id FROM project_members WHERE user_id = ?)`,
      )
      .pluck()
      .all(p.id) as string[];
    return new Set(p.projectScope === undefined ? ids : ids.filter((id) => p.projectScope!.includes(id)));
  }

  /** Rows of visible projects only; `projectIdOf` defaults to `row.projectId`, else `row.id` (a project row). */
  function filterVisible<T extends { projectId: string } | { id: string }>(
    rows: readonly T[],
    projectIdOf: (row: T) => string = (row) => ('projectId' in row ? row.projectId : row.id),
    principal?: Principal,
  ): T[] {
    const visible = visibleProjectIds(principal);
    if (visible === '*') return [...rows];
    return rows.filter((row) => visible.has(projectIdOf(row)));
  }

  /**
   * Whether a user (Web Push recipients, comment mentions, watchers) sees the project: null = anonymous (true); an
   * unknown or deactivated user does not.
   */
  function userCanSee(userId: string | null, projectId: string): boolean {
    if (userId === null) return canSeeProject(projectId, null);
    const u = db.select().from(users).where(eq(users.id, userId)).get();
    if (!u || u.deactivatedAt) return false;
    return canSeeProject(projectId, { id: u.id, name: u.name, role: u.role });
  }

  /** Unknown or hidden project: NotFoundError('Project', id). */
  function assertProject(projectId: string, principal?: Principal): void {
    if (!canSeeProject(projectId, principal)) throw new NotFoundError('Project', projectId);
  }

  /**
   * A hidden resource throws the NotFoundError its handler gives for an unknown id (`Task not found: <id>`); an
   * unknown id passes (the handler answers it itself).
   */
  function assertResource(kind: AccessKind, id: string, principal?: Principal): void {
    const projectId = projectOf(kind, id);
    if (projectId === null) return;
    if (!canSeeProject(projectId, principal)) throw new NotFoundError(SOURCES[kind].entity, id);
  }

  /** Hidden -> 404; visible but neither anonymous, admin nor project owner -> ForbiddenError (403). */
  function assertManage(projectId: string, principal?: Principal): void {
    const p = who(principal);
    const project = projectRow(projectId);
    const role = roleOf(p, projectId);
    if (!project || !canSee(p, project, role)) throw new NotFoundError('Project', projectId);
    if (!canManage(p, project, role)) throw new ForbiddenError(MANAGE_FORBIDDEN);
  }

  /** Owners whose user is active and not a viewer (the invariant of a restricted project). */
  const activeOwnerIds = (projectId: string): string[] =>
    sqlite
      .prepare(
        `SELECT m.user_id FROM project_members m JOIN users u ON u.id = m.user_id
         WHERE m.project_id = ? AND m.role = 'owner' AND u.deactivated_at IS NULL AND u.role IN ('admin', 'member')`,
      )
      .pluck()
      .all(projectId) as string[];

  /** Throws 409 when removing / demoting `userId` would leave a restricted project without an active owner. */
  const guardLastOwner = (projectId: string, visibility: ProjectVisibility, userId: string) => {
    if (visibility !== 'restricted') return;
    const owners = activeOwnerIds(projectId);
    if (owners.length === 1 && owners[0] === userId) throw new ConflictError(LAST_OWNER);
  };

  function members(projectId: string): ProjectMember[] {
    const rows = db
      .select({
        projectId: projectMembers.projectId,
        userId: projectMembers.userId,
        userName: users.name,
        userRole: users.role,
        deactivatedAt: users.deactivatedAt,
        role: projectMembers.role,
        createdAt: projectMembers.createdAt,
        updatedAt: projectMembers.updatedAt,
      })
      .from(projectMembers)
      .innerJoin(users, eq(users.id, projectMembers.userId))
      .where(eq(projectMembers.projectId, projectId))
      .all();
    return rows
      .map(({ deactivatedAt, ...r }) => ({ ...r, active: deactivatedAt === null }))
      .sort(
        (a, b) =>
          (a.role === 'owner' ? 0 : 1) - (b.role === 'owner' ? 0 : 1) ||
          a.userName.localeCompare(b.userName, undefined, { sensitivity: 'base' }),
      );
  }

  /** `GET /api/projects/:id/access`. */
  function get(projectId: string, principal?: Principal): ProjectAccess {
    const p = who(principal);
    assertProject(projectId, p);
    const project = projectRow(projectId)!;
    const myRole = roleOf(p, projectId);
    return {
      projectId,
      visibility: project.visibility,
      members: members(projectId),
      myRole,
      canManage: canManage(p, project, myRole),
    };
  }

  function setVisibility(projectId: string, visibility: ProjectVisibility, actor?: Actor): ProjectAccess {
    return ctx.mutate(() => {
      assertManage(projectId);
      const project = projectRow(projectId)!;
      if (project.visibility === visibility) return get(projectId);
      if (visibility === 'restricted' && activeOwnerIds(projectId).length === 0) {
        throw new ConflictError(RESTRICTED_NEEDS_OWNER);
      }
      db.update(projects).set({ visibility, updatedAt: now() }).where(eq(projects.id, projectId)).run();
      deps.activity.record({
        projectId,
        agentId: actor?.agentId,
        type: 'project.visibility_changed',
        payload: { from: project.visibility, to: visibility },
      });
      ctx.emit({ type: 'project.changed', projectId });
      return get(projectId);
    });
  }

  /** Grant or change a role without the manage check (project creation, invites). Same-role writes are no-ops. */
  function addMember(projectId: string, userId: string, role: ProjectMemberRole, actor?: Actor): void {
    ctx.mutate(() => {
      const project = projectRow(projectId);
      if (!project) throw new NotFoundError('Project', projectId);
      const user = db.select().from(users).where(eq(users.id, userId)).get();
      if (!user) throw new NotFoundError('User', userId);
      if (user.deactivatedAt) throw new InvalidInputError('User is deactivated');
      if (role === 'owner' && user.role === 'viewer') {
        throw new InvalidInputError('A viewer cannot own a project (viewers are read-only)');
      }
      const cur = memberRow(projectId, userId);
      if (cur?.role === role) return;
      const ts = now();
      if (!cur) {
        db.insert(projectMembers).values({ projectId, userId, role, createdAt: ts, updatedAt: ts }).run();
        deps.activity.record({
          projectId,
          agentId: actor?.agentId,
          type: 'project.member_added',
          payload: { userId, userName: user.name, role },
        });
      } else {
        if (cur.role === 'owner') guardLastOwner(projectId, project.visibility, userId);
        db.update(projectMembers)
          .set({ role, updatedAt: ts })
          .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)))
          .run();
        deps.activity.record({
          projectId,
          agentId: actor?.agentId,
          type: 'project.member_role_changed',
          payload: { userId, userName: user.name, from: cur.role, to: role },
        });
      }
      ctx.emit({ type: 'project.changed', projectId });
    });
  }

  /** `PUT /api/projects/:id/members/:userId`: manage check, then addMember. */
  function setMember(projectId: string, userId: string, role: ProjectMemberRole, actor?: Actor): ProjectAccess {
    return ctx.mutate(() => {
      assertManage(projectId);
      addMember(projectId, userId, role, actor);
      return get(projectId);
    });
  }

  function removeMember(projectId: string, userId: string, actor?: Actor): ProjectAccess {
    return ctx.mutate(() => {
      assertManage(projectId);
      const project = projectRow(projectId)!;
      const cur = memberRow(projectId, userId);
      if (!cur) throw new NotFoundError('Project member', userId);
      if (cur.role === 'owner') guardLastOwner(projectId, project.visibility, userId);
      const userName = db.select({ name: users.name }).from(users).where(eq(users.id, userId)).get()?.name ?? userId;
      db.delete(projectMembers)
        .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)))
        .run();
      deps.activity.record({
        projectId,
        agentId: actor?.agentId,
        type: 'project.member_removed',
        payload: { userId, userName, role: cur.role },
      });
      ctx.emit({ type: 'project.changed', projectId });
      return get(projectId);
    });
  }

  /**
   * The creator of a project becomes its owner when the request has a named user that exists (a viewer becomes a
   * member: viewers cannot own). Anonymous creation adds no row.
   */
  function addCreator(projectId: string, actor?: Actor): void {
    const user = currentUser();
    if (!user) return;
    const row = db.select().from(users).where(eq(users.id, user.id)).get();
    if (!row || row.deactivatedAt) return;
    addMember(projectId, user.id, row.role === 'viewer' ? 'member' : 'owner', actor);
  }

  /** `GET /api/users/memberships`: every membership row of a project the principal sees. */
  function memberships(principal?: Principal): UserMembership[] {
    const rows = db
      .select({
        userId: projectMembers.userId,
        projectId: projectMembers.projectId,
        projectName: projects.name,
        role: projectMembers.role,
      })
      .from(projectMembers)
      .innerJoin(projects, eq(projects.id, projectMembers.projectId))
      .all()
      .sort((a, b) => a.projectName.localeCompare(b.projectName, undefined, { sensitivity: 'base' }));
    return filterVisible(rows, (r) => r.projectId, principal);
  }

  return {
    projectOf,
    canSeeProject,
    visibleProjectIds,
    filterVisible,
    userCanSee,
    assertProject,
    assertResource,
    assertManage,
    get,
    setVisibility,
    setMember,
    addMember,
    addCreator,
    removeMember,
    memberships,
  };
}
