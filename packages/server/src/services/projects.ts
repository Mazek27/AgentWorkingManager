import { asc, count, eq } from 'drizzle-orm';
import type { CreateProjectInput, Project, UpdateProjectInput } from '@awm/shared';
import { projects, questions, tasks } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { emptyCounts, newId, now, type StatusCounts } from '../util.js';
import type { ActivityService } from './activity.js';
import type { Actor, ServiceContext } from './context.js';
import { normalizeRepoUrl } from './links.js';

export type ProjectWithTaskCounts = Project & {
  taskCounts: StatusCounts;
  /** Open questions to the human across the project's tasks. */
  openQuestions: number;
};

export type ProjectsService = ReturnType<typeof createProjectsService>;

export function createProjectsService(ctx: ServiceContext, deps: { activity: ActivityService }) {
  const { db } = ctx;

  // Project names are COLLATE NOCASE, so this lookup is case-insensitive.
  const getByName = (name: string): Project | null =>
    db.select().from(projects).where(eq(projects.name, name)).get() ?? null;

  const get = (id: string): Project | null => db.select().from(projects).where(eq(projects.id, id)).get() ?? null;

  const mustGet = (id: string): Project => {
    const p = get(id);
    if (!p) throw new NotFoundError('Project', id);
    return p;
  };

  function create(input: CreateProjectInput, actor?: Actor): Project {
    return ctx.mutate(() => {
      if (getByName(input.name)) throw new ConflictError(`Project name already exists: ${input.name}`);
      const ts = now();
      const project = db
        .insert(projects)
        .values({
          id: newId(),
          name: input.name,
          rootPath: input.rootPath ?? null,
          repoUrl: input.repoUrl ? normalizeRepoUrl(input.repoUrl) : null,
          description: input.description ?? null,
          createdAt: ts,
          updatedAt: ts,
        })
        .returning()
        .get();
      deps.activity.record({
        projectId: project.id,
        agentId: actor?.agentId,
        type: 'project.created',
        payload: { name: project.name },
      });
      ctx.emit({ type: 'project.changed', projectId: project.id });
      return project;
    });
  }

  function update(id: string, input: UpdateProjectInput, actor?: Actor): Project {
    return ctx.mutate(() => {
      const cur = mustGet(id);
      const patch: Partial<Pick<Project, 'name' | 'rootPath' | 'repoUrl' | 'description'>> = {};
      if (input.name !== undefined && input.name !== cur.name) {
        const other = getByName(input.name);
        if (other && other.id !== id) throw new ConflictError(`Project name already exists: ${input.name}`);
        patch.name = input.name;
      }
      if (input.rootPath !== undefined && input.rootPath !== cur.rootPath) patch.rootPath = input.rootPath;
      if (input.repoUrl !== undefined) {
        const repoUrl = input.repoUrl === null ? null : normalizeRepoUrl(input.repoUrl);
        if (repoUrl !== cur.repoUrl) patch.repoUrl = repoUrl;
      }
      if (input.description !== undefined && input.description !== cur.description) patch.description = input.description;
      const changed = Object.keys(patch);
      if (changed.length === 0) return cur;
      const project = db
        .update(projects)
        .set({ ...patch, updatedAt: now() })
        .where(eq(projects.id, id))
        .returning()
        .get();
      deps.activity.record({ projectId: id, agentId: actor?.agentId, type: 'project.updated', payload: { changed } });
      ctx.emit({ type: 'project.changed', projectId: id });
      return project;
    });
  }

  return {
    list(): ProjectWithTaskCounts[] {
      const rows = db.select().from(projects).orderBy(asc(projects.name)).all();
      const grouped = db
        .select({ projectId: tasks.projectId, status: tasks.status, n: count() })
        .from(tasks)
        .groupBy(tasks.projectId, tasks.status)
        .all();
      const byProject = new Map<string, StatusCounts>();
      for (const g of grouped) {
        const c = byProject.get(g.projectId) ?? emptyCounts();
        c[g.status] += g.n;
        c.total += g.n;
        byProject.set(g.projectId, c);
      }
      const open = new Map(
        db
          .select({ projectId: questions.projectId, n: count() })
          .from(questions)
          .where(eq(questions.status, 'open'))
          .groupBy(questions.projectId)
          .all()
          .map((r) => [r.projectId, r.n]),
      );
      return rows.map((p) => ({ ...p, taskCounts: byProject.get(p.id) ?? emptyCounts(), openQuestions: open.get(p.id) ?? 0 }));
    },
    get,
    getByName,
    /** Throws NotFoundError when missing. */
    mustGet,
    create,
    update,
    /** Fills in rootPath on an existing project that has none. */
    getOrCreateByName(name: string, rootPath?: string): Project {
      return ctx.mutate(() => {
        const existing = getByName(name);
        if (!existing) return create({ name, ...(rootPath ? { rootPath } : {}) });
        if (rootPath && !existing.rootPath) return update(existing.id, { rootPath });
        return existing;
      });
    },
  };
}
