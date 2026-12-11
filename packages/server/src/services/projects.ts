import {
  type AgentCleanup,
  type AutoResumeSettings,
  type CreateProjectInput,
  canonicalRepoUrl,
  type DodItem,
  deriveProjectKey,
  PROJECT_NOTES_MAX,
  type Project,
  type ProjectGates,
  type ProjectNotes,
  type ProjectWithCounts,
  projectRoots,
  ROOT_PATHS_MAX,
  type SetProjectNotesInput,
  sameRepoUrl,
  type TaskCounts,
  type UpdateProjectInput,
} from '@awm/shared';
import { and, asc, count, eq, getTableColumns, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { activity, agents, projectMembers, projectNotes, projects, questions, tasks, users } from '../db/schema.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../errors.js';
import { emptyTaskCounts, newId, now } from '../util.js';
import type { AccessService } from './access.js';
import type { ActivityService } from './activity.js';
import { type Actor, isAgentActor, type ServiceContext } from './context.js';
import { isAbsolutePath, isUnderRoot, normalizeRepoUrl, samePath } from './links.js';
import { currentUser } from './request-user.js';
import { orphanedTask } from './task-queries.js';

/** `taskCounts` exclude archived tasks; `archivedCount` counts them (CONTRACT "Archiving"). */

/** 409 of `prMergeAction: 'in_review'` in a project without the review gate (CONTRACT "PR status"). */
export const PR_MERGE_IN_REVIEW_OFF_MESSAGE =
  'This project has no review gate: the in_review merge action needs it (turn the gate on in the project Settings, or use done)';
export type ProjectWithTaskCounts = ProjectWithCounts;

export type ProjectsService = ReturnType<typeof createProjectsService>;

/** What `register_agent` / worker register resolve a project from (CONTRACT "Project identity"). */
export interface ProjectIdentityInput {
  name: string;
  rootPath?: string;
  /** Any git remote form; canonicalised with `canonicalRepoUrl`, an unparseable one counts as absent. */
  repoUrl?: string | null;
}

/** Length of the appended text kept as `excerpt` in the `project.notes_updated` payload. */
export const NOTES_EXCERPT_MAX = 120;

/** The Definition of Done a new project starts with (and an existing project with an empty one is seeded with once). */
export const DEFAULT_DEFINITION_OF_DONE: readonly string[] = [
  'Merged to the default branch via PR',
  'Typecheck and tests green on the merged main',
  'No commits left on an unpushed branch',
];

/**
 * The new Definition of Done for `texts` (trimmed, in order): an item whose text equals an existing item's
 * text keeps that item's id, every other text gets a new id.
 */
export function buildDefinitionOfDone(current: DodItem[], texts: string[]): DodItem[] {
  const ids = new Map(current.map((i) => [i.text, i.id]));
  return texts.map((raw) => {
    const text = raw.trim();
    const id = ids.get(text);
    if (id !== undefined) ids.delete(text);
    return { id: id ?? newId(), text };
  });
}

/**
 * The stored `rootPaths` for `input` (CONTRACT "Root paths"): trimmed, blank entries, duplicates and the primary
 * `rootPath` dropped (same comparison as `samePath`), at most ROOT_PATHS_MAX.
 */
export function cleanRootPaths(input: readonly string[], rootPath: string | null): string[] {
  const out: string[] = [];
  for (const raw of input) {
    const p = raw.trim();
    if (!p || (rootPath && samePath(p, rootPath)) || out.some((o) => samePath(o, p))) continue;
    out.push(p);
  }
  return out.slice(0, ROOT_PATHS_MAX);
}

/**
 * Project columns of the API (`next_task_number` is the server's task counter and `pr_sync_etag` the PR key sync's
 * cache validator, never exposed).
 */
const { nextTaskNumber: _nextTaskNumber, prSyncEtag: _prSyncEtag, ...projectColumns } = getTableColumns(projects);

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

const sameDod = (a: DodItem[], b: DodItem[]) =>
  a.length === b.length && a.every((item, i) => item.id === b[i].id && item.text === b[i].text);

/** JSON with sorted object keys, for a key-order independent deep-equal of plain JSON values. */
const canonicalJson = (v: unknown): string =>
  JSON.stringify(v, (_k, val: unknown) =>
    val && typeof val === 'object' && !Array.isArray(val)
      ? Object.fromEntries(
          Object.entries(val as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : val,
  );

/** Message of the 403 for a gate command change by an agent or a non-admin user (CONTRACT "Gates"). */
export const GATE_COMMANDS_FORBIDDEN = 'Forbidden: only an admin can change gate commands';

/**
 * Who may change `buildCommand` / `testCommand` (they run on the agents' machines): a human, never an agent, and only
 * an admin or the anonymous local owner (`canManageUsers`); no request user at all (CLI, tests) passes too.
 */
function canChangeGateCommands(actor: Actor, opts?: { agentRequest?: boolean; local?: boolean }): boolean {
  if (isAgentActor(actor) || opts?.agentRequest) return false;
  const user = currentUser();
  // Anonymous (auth off): only a local peer; `local` absent = no REST request (CLI, tests).
  return user === null ? opts?.local !== false : user.role === 'admin';
}

export function createProjectsService(ctx: ServiceContext, deps: { activity: ActivityService; access: AccessService }) {
  const { db } = ctx;

  // Project names are COLLATE NOCASE, so this lookup is case-insensitive.
  const getByName = (name: string): Project | null =>
    db.select(projectColumns).from(projects).where(eq(projects.name, name)).get() ?? null;

  const get = (id: string): Project | null =>
    db.select(projectColumns).from(projects).where(eq(projects.id, id)).get() ?? null;

  /** The project holding `key` (case-insensitive, like the unique index), or null. */
  const getByKey = (key: string): Project | null =>
    db.select(projectColumns).from(projects).where(sql`${projects.key} = ${key} COLLATE NOCASE`).get() ?? null;

  const keyTaken = (key: string) => new ConflictError(`Project key already exists: ${key}`);

  /**
   * The project whose stored `repoUrl` is the same repository as `repoUrl` (`sameRepoUrl`: any remote form, case-
   * insensitive), other than `exceptId`, or null. Projects are few, so this scans them in memory.
   */
  const findByRepoUrl = (repoUrl: string, exceptId?: string): Project | null => {
    const hit = db
      .select({ id: projects.id, repoUrl: projects.repoUrl })
      .from(projects)
      .where(isNotNull(projects.repoUrl))
      .all()
      .find((r) => r.id !== exceptId && sameRepoUrl(r.repoUrl, repoUrl));
    return hit ? get(hit.id) : null;
  };

  /** A repository identifies one project (CONTRACT "Project identity"): 409 when another project already has it. */
  const assertRepoUrlFree = (repoUrl: string | null, exceptId?: string) => {
    if (!repoUrl) return;
    const other = findByRepoUrl(repoUrl, exceptId);
    if (other) throw new ConflictError(`Repository already linked to project "${other.name}": ${repoUrl}`);
  };

  const mustGet = (id: string): Project => {
    const p = get(id);
    if (!p) throw new NotFoundError('Project', id);
    return p;
  };

  function create(input: CreateProjectInput, actor?: Actor): Project {
    return ctx.mutate(() => {
      if (getByName(input.name)) throw new ConflictError(`Project name already exists: ${input.name}`);
      // CONTRACT "Task keys": an explicit key must be free; otherwise one is derived from the name.
      if (input.key !== undefined && getByKey(input.key)) throw keyTaken(input.key);
      const key =
        input.key ??
        deriveProjectKey(
          input.name,
          db
            .select({ key: projects.key })
            .from(projects)
            .all()
            .flatMap((r) => (r.key ? [r.key] : [])),
        );
      const repoUrl = input.repoUrl ? normalizeRepoUrl(input.repoUrl) : null;
      assertRepoUrlFree(repoUrl);
      const ts = now();
      const project = db
        .insert(projects)
        .values({
          id: newId(),
          name: input.name,
          key,
          rootPath: input.rootPath ?? null,
          repoUrl,
          githubRepo: input.githubRepo ?? null,
          description: input.description ?? null,
          definitionOfDone: buildDefinitionOfDone([], [...DEFAULT_DEFINITION_OF_DONE]),
          createdAt: ts,
          updatedAt: ts,
        })
        .returning(projectColumns)
        .get();
      deps.activity.record({
        projectId: project.id,
        agentId: actor?.agentId,
        type: 'project.created',
        payload: { name: project.name },
      });
      // A named creator becomes the owner (CONTRACT "Project access"); anonymous creation adds no member.
      deps.access.addCreator(project.id, actor);
      ctx.emit({ type: 'project.changed', projectId: project.id });
      return project;
    });
  }

  /**
   * Applies `input` (only the fields that differ; none = no-op, no activity). `opts.agentRequest`: the REST request
   * named an agent (`x-awm-agent-id`), even an unknown one; gate command changes are then refused like an agent's.
   * `opts.local`: the request came from a local peer; `false` refuses an anonymous gate command change.
   */
  function update(
    id: string,
    input: UpdateProjectInput,
    actor?: Actor,
    opts?: { agentRequest?: boolean; local?: boolean },
  ): Project {
    return ctx.mutate(() => {
      const cur = mustGet(id);
      const patch: Partial<
        Pick<
          Project,
          | 'name'
          | 'key'
          | 'rootPath'
          | 'rootPaths'
          | 'repoUrl'
          | 'githubRepo'
          | 'description'
          | 'definitionOfDone'
          | 'agentCleanup'
          | 'autoResume'
          | 'reviewRequired'
          | 'requireCriteria'
          | 'toolTrace'
          | 'wipLimit'
          | 'prMergeAction'
          | 'gates'
          | 'prKeyMatch'
          | 'budgetUsd'
        >
      > = {};
      if (input.name !== undefined && input.name !== cur.name) {
        const other = getByName(input.name);
        if (other && other.id !== id) throw new ConflictError(`Project name already exists: ${input.name}`);
        patch.name = input.name;
      }
      // A new key changes every task key of the project; the old keys stop resolving (CONTRACT "Task keys").
      if (input.key !== undefined && input.key !== cur.key) {
        const other = getByKey(input.key);
        if (other && other.id !== id) throw keyTaken(input.key);
        patch.key = input.key;
      }
      if (input.rootPath !== undefined && input.rootPath !== cur.rootPath) patch.rootPath = input.rootPath;
      // A new primary that was one of the other roots leaves that list (the old primary is not kept).
      const nextRoot = patch.rootPath !== undefined ? patch.rootPath : cur.rootPath;
      if (input.rootPaths !== undefined || patch.rootPath !== undefined) {
        const next = cleanRootPaths(input.rootPaths ?? cur.rootPaths, nextRoot);
        if (!sameList(next, cur.rootPaths)) patch.rootPaths = next;
      }
      if (input.repoUrl !== undefined) {
        const repoUrl = input.repoUrl === null ? null : normalizeRepoUrl(input.repoUrl);
        if (repoUrl !== cur.repoUrl) {
          assertRepoUrlFree(repoUrl, id);
          patch.repoUrl = repoUrl;
        }
      }
      if (input.githubRepo !== undefined && input.githubRepo !== cur.githubRepo) patch.githubRepo = input.githubRepo;
      if (input.description !== undefined && input.description !== cur.description)
        patch.description = input.description;
      if (input.definitionOfDone !== undefined) {
        const next = buildDefinitionOfDone(cur.definitionOfDone, input.definitionOfDone);
        if (!sameDod(next, cur.definitionOfDone)) patch.definitionOfDone = next;
      }
      if (input.agentCleanup !== undefined) {
        // Merged: omitted fields keep their value (CONTRACT "Agent cleanup").
        const next: AgentCleanup = { ...cur.agentCleanup, ...input.agentCleanup };
        const c = cur.agentCleanup;
        if (next.enabled !== c.enabled || next.idleMinutes !== c.idleMinutes || next.onTaskDone !== c.onTaskDone) {
          patch.agentCleanup = next;
        }
      }
      if (input.autoResume !== undefined) {
        // Merged: omitted fields keep their value.
        const next: AutoResumeSettings = { ...cur.autoResume, ...input.autoResume };
        if (canonicalJson(next) !== canonicalJson(cur.autoResume)) patch.autoResume = next;
      }
      if (input.wipLimit !== undefined && input.wipLimit !== cur.wipLimit) patch.wipLimit = input.wipLimit;
      if (input.reviewRequired !== undefined && input.reviewRequired !== cur.reviewRequired) {
        patch.reviewRequired = input.reviewRequired;
      }
      if (input.requireCriteria !== undefined && input.requireCriteria !== cur.requireCriteria) {
        patch.requireCriteria = input.requireCriteria;
      }
      if (input.prKeyMatch !== undefined && input.prKeyMatch !== cur.prKeyMatch) patch.prKeyMatch = input.prKeyMatch;
      if (input.toolTrace !== undefined && input.toolTrace !== cur.toolTrace) patch.toolTrace = input.toolTrace;
      if (input.budgetUsd !== undefined && input.budgetUsd !== (cur.budgetUsd ?? null))
        patch.budgetUsd = input.budgetUsd;
      if (input.prMergeAction !== undefined && input.prMergeAction !== cur.prMergeAction) {
        // `in_review` needs the review gate (after this update); `done` under the gate is applied as in_review.
        if (input.prMergeAction === 'in_review' && !(patch.reviewRequired ?? cur.reviewRequired)) {
          throw new ConflictError(PR_MERGE_IN_REVIEW_OFF_MESSAGE);
        }
        patch.prMergeAction = input.prMergeAction;
      }
      if (input.gates !== undefined) {
        // Merged: omitted fields keep their value, arrays replace (CONTRACT "Gates").
        const next: ProjectGates = { ...cur.gates, ...input.gates };
        const commandsChanged =
          next.buildCommand !== cur.gates.buildCommand || next.testCommand !== cur.gates.testCommand;
        if (commandsChanged && !canChangeGateCommands(actor, opts)) throw new ForbiddenError(GATE_COMMANDS_FORBIDDEN);
        if (canonicalJson(next) !== canonicalJson(cur.gates)) patch.gates = next;
      }
      const changed = Object.keys(patch);
      if (changed.length === 0) return cur;
      const project = db
        .update(projects)
        .set({ ...patch, updatedAt: now() })
        .where(eq(projects.id, id))
        .returning(projectColumns)
        .get();
      deps.activity.record({ projectId: id, agentId: actor?.agentId, type: 'project.updated', payload: { changed } });
      ctx.emit({ type: 'project.changed', projectId: id });
      return project;
    });
  }

  /**
   * The project an agent or worker registers into (CONTRACT "Project identity"), in one transaction:
   * 1. with a parseable `repoUrl`, the project linked to that repository (`sameRepoUrl`), whatever its name;
   * 2. else the project named `name`; when it has no `repoUrl` the canonical one is stored (a different stored
   *    repository is kept);
   * 3. else a new project `name` with the canonical `repoUrl`.
   * On the project found, `rootPath` is filled in when missing, a stored non-absolute rootPath is repaired by an
   * absolute one, and an absolute rootPath outside every known root (another folder, OS or machine) is added to
   * `rootPaths` (CONTRACT "Root paths") while there is room; one `update` applies the repoUrl and root changes.
   * A project the request user cannot see throws ForbiddenError.
   */
  function resolveProject(input: ProjectIdentityInput): Project {
    return ctx.mutate(() => {
      const { name, rootPath } = input;
      const canonical = canonicalRepoUrl(input.repoUrl);
      const byRepo = canonical ? findByRepoUrl(canonical) : null;
      const existing = byRepo ?? getByName(name);
      if (!existing) {
        return create({ name, ...(rootPath ? { rootPath } : {}), ...(canonical ? { repoUrl: canonical } : {}) });
      }
      if (!deps.access.canSeeProject(existing.id)) {
        throw new ForbiddenError(
          `No access to project "${byRepo ? existing.name : name}"; ask a project owner or an admin to add you`,
        );
      }
      const patch: UpdateProjectInput = {};
      if (rootPath) {
        if (!existing.rootPath || (isAbsolutePath(rootPath) && !isAbsolutePath(existing.rootPath))) {
          patch.rootPath = rootPath;
        } else if (
          isAbsolutePath(rootPath) &&
          existing.rootPaths.length < ROOT_PATHS_MAX &&
          !projectRoots(existing).some((root) => isUnderRoot(rootPath, root))
        ) {
          patch.rootPaths = [...existing.rootPaths, rootPath.trim()];
        }
      }
      if (canonical && !existing.repoUrl) patch.repoUrl = canonical;
      const patched = Object.keys(patch).length > 0 ? update(existing.id, patch) : existing;
      return seedDefaultDod(patched);
    });
  }

  /**
   * Seeds the default Definition of Done once into a project whose DoD is empty (CONTRACT "Definition of done"):
   * not when the activity log has a `project.dod_seeded` row or a `project.updated` row that changed
   * `definitionOfDone` (a cleared DoD stays empty). Records `project.dod_seeded`, emits `project.changed`.
   */
  function seedDefaultDod(project: Project): Project {
    if (project.definitionOfDone.length > 0) return project;
    const history = db
      .select({ type: activity.type, payload: activity.payload })
      .from(activity)
      .where(and(eq(activity.projectId, project.id), inArray(activity.type, ['project.dod_seeded', 'project.updated'])))
      .all();
    const blocked = history.some(
      (r) =>
        r.type === 'project.dod_seeded' ||
        (Array.isArray(r.payload?.changed) && (r.payload.changed as unknown[]).includes('definitionOfDone')),
    );
    if (blocked) return project;
    const seeded = db
      .update(projects)
      .set({ definitionOfDone: buildDefinitionOfDone([], [...DEFAULT_DEFINITION_OF_DONE]), updatedAt: now() })
      .where(eq(projects.id, project.id))
      .returning(projectColumns)
      .get();
    deps.activity.record({
      projectId: project.id,
      type: 'project.dod_seeded',
      payload: { items: DEFAULT_DEFINITION_OF_DONE.length },
    });
    ctx.emit({ type: 'project.changed', projectId: project.id });
    return seeded;
  }

  const notesRow = (projectId: string) =>
    db.select().from(projectNotes).where(eq(projectNotes.projectId, projectId)).get() ?? null;

  /** Throws NotFoundError for an unknown project. No row or cleared text: version 0 / notes null. */
  function getNotes(projectId: string): ProjectNotes {
    mustGet(projectId);
    const row = notesRow(projectId);
    return {
      projectId,
      notes: row && row.text !== '' ? row.text : null,
      version: row?.version ?? 0,
      updatedAt: row?.updatedAt ?? null,
      updatedByName: row?.updatedByName ?? null,
    };
  }

  /**
   * Replaces or appends to the project's notes (CONTRACT "Project notes"). A stale `baseVersion` or an append
   * past PROJECT_NOTES_MAX throws ConflictError; an identical replace or an empty append is a no-op (no
   * activity, no event). Records `project.notes_updated` and emits `project.changed`.
   */
  function setNotes(projectId: string, input: SetProjectNotesInput, actor?: Actor): ProjectNotes {
    return ctx.mutate(() => {
      const current = getNotes(projectId);
      if (input.baseVersion !== undefined && input.baseVersion !== current.version) {
        throw new ConflictError(
          `Project notes changed (now v${current.version}, you sent baseVersion ${input.baseVersion}); re-read with get_project_notes`,
        );
      }
      const mode = input.mode ?? 'replace';
      const cur = current.notes ?? '';
      let next: string;
      let excerpt: string | undefined;
      if (mode === 'replace') {
        next = input.text.trimEnd();
      } else {
        const added = input.text.trim();
        if (added === '') return current;
        next = cur ? `${cur}\n\n${added}` : added;
        excerpt = added.slice(0, NOTES_EXCERPT_MAX);
      }
      if (next.length > PROJECT_NOTES_MAX) {
        throw new ConflictError(
          `Project notes would be ${next.length} chars (max ${PROJECT_NOTES_MAX}); condense them with mode "replace"`,
        );
      }
      if (next === cur) return current;
      const agent = actor?.agentId
        ? (db.select({ id: agents.id, name: agents.name }).from(agents).where(eq(agents.id, actor.agentId)).get() ??
          null)
        : null;
      const version = current.version + 1;
      const values = {
        text: next,
        version,
        updatedByAgentId: agent?.id ?? null,
        updatedByName: agent?.name ?? null,
        updatedAt: now(),
      };
      db.insert(projectNotes)
        .values({ projectId, ...values })
        .onConflictDoUpdate({ target: projectNotes.projectId, set: values })
        .run();
      deps.activity.record({
        projectId,
        agentId: actor?.agentId,
        type: 'project.notes_updated',
        payload: {
          mode,
          version,
          length: next.length,
          prevLength: cur.length,
          ...(excerpt !== undefined ? { excerpt } : {}),
        },
      });
      ctx.emit({ type: 'project.changed', projectId });
      return {
        projectId,
        notes: next === '' ? null : next,
        version,
        updatedAt: values.updatedAt,
        updatedByName: values.updatedByName,
      };
    });
  }

  return {
    list(): ProjectWithTaskCounts[] {
      const rows = db.select(projectColumns).from(projects).orderBy(asc(projects.name)).all();
      const grouped = db
        .select({ projectId: tasks.projectId, status: tasks.status, n: count() })
        .from(tasks)
        .where(and(isNull(tasks.archivedAt), isNull(tasks.deletedAt)))
        .groupBy(tasks.projectId, tasks.status)
        .all();
      const archived = new Map(
        db
          .select({ projectId: tasks.projectId, n: count() })
          .from(tasks)
          .where(and(isNotNull(tasks.archivedAt), isNull(tasks.deletedAt)))
          .groupBy(tasks.projectId)
          .all()
          .map((r) => [r.projectId, r.n]),
      );
      const byProject = new Map<string, TaskCounts>();
      for (const g of grouped) {
        const c = byProject.get(g.projectId) ?? emptyTaskCounts();
        c[g.status] += g.n;
        c.total += g.n;
        byProject.set(g.projectId, c);
      }
      const open = new Map(
        db
          .select({ projectId: questions.projectId, n: count() })
          .from(questions)
          .innerJoin(tasks, eq(tasks.id, questions.taskId))
          .where(and(eq(questions.status, 'open'), isNull(tasks.deletedAt)))
          .groupBy(questions.projectId)

          .all()
          .map((r) => [r.projectId, r.n]),
      );
      const orphaned = new Map(
        db
          .select({ projectId: tasks.projectId, n: count() })
          .from(tasks)
          .where(and(isNull(tasks.archivedAt), isNull(tasks.deletedAt), orphanedTask))
          .groupBy(tasks.projectId)
          .all()
          .map((r) => [r.projectId, r.n]),
      );
      const members = new Map(
        db
          .select({ projectId: projectMembers.projectId, n: count() })
          .from(projectMembers)
          .innerJoin(users, eq(users.id, projectMembers.userId))
          .where(isNull(users.deactivatedAt))
          .groupBy(projectMembers.projectId)
          .all()
          .map((r) => [r.projectId, r.n]),
      );
      return rows.map((p) => ({
        ...p,
        memberCount: members.get(p.id) ?? 0,
        taskCounts: byProject.get(p.id) ?? emptyTaskCounts(),
        archivedCount: archived.get(p.id) ?? 0,
        openQuestions: open.get(p.id) ?? 0,
        orphanedCount: orphaned.get(p.id) ?? 0,
      }));
    },
    get,
    getByName,
    getByKey,
    /** Throws NotFoundError when missing. */
    mustGet,
    create,
    update,
    getNotes,
    setNotes,
    resolveProject,
    /** `resolveProject` by name only (no repository). */
    getOrCreateByName(name: string, rootPath?: string): Project {
      return resolveProject({ name, ...(rootPath ? { rootPath } : {}) });
    },
  };
}
