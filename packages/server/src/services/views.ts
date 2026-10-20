import {
  type CreateViewInput,
  MAX_VIEWS_PER_PROJECT,
  type SavedView,
  type UpdateViewInput,
  type ViewQuery,
} from '@awm/shared';
import { and, asc, count, eq, ne } from 'drizzle-orm';
import { views } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { Actor, ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';

export type ViewsService = ReturnType<typeof createViewsService>;

const UPDATABLE = ['name', 'tab', 'query', 'isDefault'] as const;

/** Stable JSON of a query (sorted keys) for deep-equality. */
const canon = (q: ViewQuery): string => JSON.stringify(Object.entries(q).sort(([a], [b]) => a.localeCompare(b)));

/** A UNIQUE violation (another process inserted the same name first) becomes a ConflictError. */
function mapUnique<T>(name: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw new ConflictError(`View name already exists: ${name}`);
    }
    throw err;
  }
}

/**
 * Saved filter views (CONTRACT "Saved views"): a named set of List / Board URL params plus the tab it opens, for
 * humans (REST / UI only, no MCP). Names are unique per project case-insensitively; at most one default per project
 * (setting a new one clears the old in the same transaction). Every mutation records `view.*` activity (taskId
 * null) and emits `view.changed {projectId}` after commit; views carry no undo data.
 */
export function createViewsService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; projects: ProjectsService },
) {
  const { db } = ctx;

  const emit = (projectId: string) => ctx.emit({ type: 'view.changed', projectId });

  const getByName = (projectId: string, name: string): SavedView | null =>
    db
      .select()
      .from(views)
      .where(and(eq(views.projectId, projectId), eq(views.name, name.trim())))
      .get() ?? null;

  /** Views of the project by name (case-insensitively); NotFoundError for an unknown project. */
  const list = (projectId: string): SavedView[] => {
    deps.projects.mustGet(projectId);
    const rows = db.select().from(views).where(eq(views.projectId, projectId)).orderBy(asc(views.id)).all();
    return rows.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  };

  /** NotFoundError when the view is missing or belongs to another project. */
  const mustGetIn = (projectId: string, id: string): SavedView => {
    const v = db.select().from(views).where(eq(views.id, id)).get();
    if (!v || v.projectId !== projectId) throw new NotFoundError('View', id);
    return v;
  };

  const clearDefault = (projectId: string, exceptId?: string) => {
    const cond = exceptId
      ? and(eq(views.projectId, projectId), eq(views.isDefault, true), ne(views.id, exceptId))
      : and(eq(views.projectId, projectId), eq(views.isDefault, true));
    db.update(views).set({ isDefault: false, updatedAt: now() }).where(cond).run();
  };

  return {
    list,
    mustGetIn,

    /** ConflictError for a taken name or MAX_VIEWS_PER_PROJECT views; `isDefault` clears the old default first. */
    create(projectId: string, input: CreateViewInput, actor?: Actor): SavedView {
      return ctx.mutate(() => {
        deps.projects.mustGet(projectId);
        if (getByName(projectId, input.name)) throw new ConflictError(`View name already exists: ${input.name}`);
        const n = db.select({ n: count() }).from(views).where(eq(views.projectId, projectId)).get()!.n;
        if (n >= MAX_VIEWS_PER_PROJECT) {
          throw new ConflictError(`Too many views in the project (max ${MAX_VIEWS_PER_PROJECT})`);
        }
        const isDefault = input.isDefault === true;
        if (isDefault) clearDefault(projectId);
        const ts = now();
        const row = mapUnique(input.name, () =>
          db
            .insert(views)
            .values({
              id: newId(),
              projectId,
              name: input.name,
              tab: input.tab,
              query: input.query,
              isDefault,
              createdAt: ts,
              updatedAt: ts,
            })
            .returning()
            .get(),
        );
        deps.activity.record({
          projectId,
          agentId: actor?.agentId,
          type: 'view.created',
          payload: { name: row.name, tab: row.tab, isDefault: row.isDefault },
        });
        emit(projectId);
        return row;
      });
    },

    /** Diffs name / tab / query / isDefault; a no-op writes nothing. Rename conflict: ConflictError. */
    update(projectId: string, id: string, input: UpdateViewInput, actor?: Actor): SavedView {
      return ctx.mutate(() => {
        const cur = mustGetIn(projectId, id);
        const patch: Partial<Pick<SavedView, (typeof UPDATABLE)[number]>> = {};
        if (input.name !== undefined && input.name !== cur.name) {
          const other = getByName(projectId, input.name);
          if (other && other.id !== cur.id) throw new ConflictError(`View name already exists: ${input.name}`);
          patch.name = input.name;
        }
        if (input.tab !== undefined && input.tab !== cur.tab) patch.tab = input.tab;
        if (input.query !== undefined && canon(input.query) !== canon(cur.query)) patch.query = input.query;
        if (input.isDefault !== undefined && input.isDefault !== cur.isDefault) patch.isDefault = input.isDefault;
        const changed = UPDATABLE.filter((k) => k in patch);
        if (changed.length === 0) return cur;
        if (patch.isDefault) clearDefault(projectId, id);
        const row = mapUnique(patch.name ?? cur.name, () =>
          db
            .update(views)
            .set({ ...patch, updatedAt: now() })
            .where(eq(views.id, id))
            .returning()
            .get(),
        );
        deps.activity.record({
          projectId,
          agentId: actor?.agentId,
          type: 'view.updated',
          payload: { name: row.name, changed },
        });
        emit(projectId);
        return row;
      });
    },

    /** Hard delete. */
    delete(projectId: string, id: string, actor?: Actor): SavedView {
      return ctx.mutate(() => {
        const cur = mustGetIn(projectId, id);
        db.delete(views).where(eq(views.id, id)).run();
        deps.activity.record({ projectId, agentId: actor?.agentId, type: 'view.deleted', payload: { name: cur.name } });
        emit(projectId);
        return cur;
      });
    },
  };
}
