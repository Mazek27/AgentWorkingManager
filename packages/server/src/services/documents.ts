import {
  type AttachDocumentInput,
  type AttachDocumentResult,
  DOCUMENT_VERSIONS_KEPT,
  type DocumentMeta,
  type DocumentVersionMeta,
  type TaskDocument,
  utf8Bytes,
} from '@awm/shared';
import { and, asc, desc, eq, isNull, notInArray, type SQL } from 'drizzle-orm';
import { documentVersions, subtasks, taskDocuments, tasks } from '../db/schema.js';
import { NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import { emitTaskChanged } from './task-events.js';
import { assertLiveSubtaskOf, authorOf, mustGetLiveTaskRef } from './task-queries.js';

export type DocumentsService = ReturnType<typeof createDocumentsService>;

type DocumentRow = typeof taskDocuments.$inferSelect;

/** Columns of a DocumentMeta (everything but `project_id` and `content`). */
const metaColumns = {
  id: taskDocuments.id,
  taskId: taskDocuments.taskId,
  subtaskId: taskDocuments.subtaskId,
  name: taskDocuments.name,
  size: taskDocuments.size,
  version: taskDocuments.version,
  agentId: taskDocuments.agentId,
  agentName: taskDocuments.agentName,
  userId: taskDocuments.userId,
  userName: taskDocuments.userName,
  createdAt: taskDocuments.createdAt,
  updatedAt: taskDocuments.updatedAt,
};

const toMeta = ({ projectId: _projectId, content: _content, ...meta }: DocumentRow): DocumentMeta => meta;

/** Visible documents of a task (with a `LEFT JOIN subtasks`): its own and its live subtasks'; `subtaskId` narrows. */
const visible = (taskId: string, subtaskId?: string): SQL =>
  and(
    eq(taskDocuments.taskId, taskId),
    subtaskId === undefined ? undefined : eq(taskDocuments.subtaskId, subtaskId),
    isNull(subtasks.deletedAt),
  )!;

/**
 * Task documents (CONTRACT "Documents"): named Markdown attached to a task or subtask, versioned by name. Writes
 * record `document.attached` / `document.deleted` and emit `task.changed`.
 */
export function createDocumentsService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService },
) {
  const { db } = ctx;

  const touch = (actor: Actor) => {
    if (actor?.agentId) deps.agents.touch(actor.agentId);
  };

  const metas = (where: SQL): DocumentMeta[] =>
    db
      .select(metaColumns)
      .from(taskDocuments)
      .leftJoin(subtasks, eq(subtasks.id, taskDocuments.subtaskId))
      .where(where)
      .orderBy(asc(taskDocuments.subtaskId), asc(taskDocuments.name))
      .all();

  /** The document while its task (and subtask) are live; `Document not found: <id>` otherwise. */
  const mustGetVisible = (documentId: string): DocumentRow => {
    const row = db.select().from(taskDocuments).where(eq(taskDocuments.id, documentId)).get();
    const task = row
      ? db.select({ deletedAt: tasks.deletedAt }).from(tasks).where(eq(tasks.id, row.taskId)).get()
      : undefined;
    const sub = row?.subtaskId
      ? db.select({ deletedAt: subtasks.deletedAt }).from(subtasks).where(eq(subtasks.id, row.subtaskId)).get()
      : undefined;
    if (!row || !task || task.deletedAt || sub?.deletedAt) throw new NotFoundError('Document', documentId);
    return row;
  };

  return {
    /**
     * Attaches `input.content` as document `input.name` of the task, or of its live subtask `subtaskId`. One IMMEDIATE
     * transaction, so concurrent uploads of one name become consecutive versions. New name: version 1. Existing name
     * with other content: the current content moves to `document_versions` (the newest DOCUMENT_VERSIONS_KEPT are
     * kept), version + 1. Identical content: nothing is written, `unchanged: true`. Done / archived tasks are fine;
     * a missing or deleted task / subtask is NotFoundError. The size cap is enforced at the boundary.
     */
    attach(taskId: string, input: AttachDocumentInput, actor?: Actor): AttachDocumentResult {
      const result = ctx.mutate((): AttachDocumentResult => {
        const task = mustGetLiveTaskRef(db, taskId);
        if (input.subtaskId !== undefined) assertLiveSubtaskOf(db, taskId, input.subtaskId);
        const subtaskId = input.subtaskId ?? null;
        const cur = db
          .select()
          .from(taskDocuments)
          .where(
            and(
              eq(taskDocuments.taskId, taskId),
              subtaskId === null ? isNull(taskDocuments.subtaskId) : eq(taskDocuments.subtaskId, subtaskId),
              eq(taskDocuments.name, input.name),
            ),
          )
          .get();
        if (cur && cur.content === input.content) return { ...toMeta(cur), unchanged: true };

        const ts = now();
        const author = authorOf(db, actor);
        const size = utf8Bytes(input.content);
        let row: DocumentRow;
        if (!cur) {
          row = db
            .insert(taskDocuments)
            .values({
              id: newId(),
              projectId: task.projectId,
              taskId,
              subtaskId,
              name: input.name,
              content: input.content,
              size,
              version: 1,
              ...author,
              createdAt: ts,
              updatedAt: ts,
            })
            .returning()
            .get();
        } else {
          db.insert(documentVersions)
            .values({
              id: newId(),
              documentId: cur.id,
              version: cur.version,
              content: cur.content,
              size: cur.size,
              agentId: cur.agentId,
              agentName: cur.agentName,
              userId: cur.userId,
              userName: cur.userName,
              createdAt: cur.updatedAt,
            })
            .run();
          row = db
            .update(taskDocuments)
            .set({ content: input.content, size, version: cur.version + 1, ...author, updatedAt: ts })
            .where(eq(taskDocuments.id, cur.id))
            .returning()
            .get();
          const keep = db
            .select({ id: documentVersions.id })
            .from(documentVersions)
            .where(eq(documentVersions.documentId, cur.id))
            .orderBy(desc(documentVersions.version))
            .limit(DOCUMENT_VERSIONS_KEPT);
          db.delete(documentVersions)
            .where(and(eq(documentVersions.documentId, cur.id), notInArray(documentVersions.id, keep)))
            .run();
        }
        db.update(tasks).set({ updatedAt: ts }).where(eq(tasks.id, taskId)).run();
        deps.activity.record({
          projectId: task.projectId,
          taskId,
          subtaskId,
          agentId: actor?.agentId,
          type: 'document.attached',
          payload: { documentId: row.id, name: row.name, size: row.size, version: row.version, subtaskId },
        });
        emitTaskChanged(ctx, task.projectId, taskId);
        return { ...toMeta(row), unchanged: false };
      });
      touch(actor);
      return result;
    },

    /** Metas of a live task's documents (all, or one live subtask's): task-level first, then by subtask id and name. */
    list(taskId: string, subtaskId?: string): DocumentMeta[] {
      mustGetLiveTaskRef(db, taskId);
      if (subtaskId !== undefined) assertLiveSubtaskOf(db, taskId, subtaskId);
      return metas(visible(taskId, subtaskId));
    },

    /** TaskDetail.documents. No liveness check: the trash view shows a deleted task's documents. */
    forDetail(taskId: string): DocumentMeta[] {
      return metas(visible(taskId));
    },

    /** The current version, or a kept older `version`; NotFoundError for a hidden document or a pruned / unknown version. */
    get(documentId: string, version?: number): TaskDocument {
      const doc = mustGetVisible(documentId);
      if (version === undefined || version === doc.version) return { ...toMeta(doc), content: doc.content };
      const old = db
        .select()
        .from(documentVersions)
        .where(and(eq(documentVersions.documentId, documentId), eq(documentVersions.version, version)))
        .get();
      if (!old) throw new NotFoundError('Document version', `${documentId} v${version}`);
      return {
        ...toMeta(doc),
        version: old.version,
        size: old.size,
        agentId: old.agentId,
        agentName: old.agentName,
        userId: old.userId,
        userName: old.userName,
        updatedAt: old.createdAt,
        content: old.content,
      };
    },

    /** Versions newest first, the current one included (at most DOCUMENT_VERSIONS_KEPT + 1). */
    versions(documentId: string): DocumentVersionMeta[] {
      const doc = mustGetVisible(documentId);
      const older = db
        .select({
          version: documentVersions.version,
          size: documentVersions.size,
          agentId: documentVersions.agentId,
          agentName: documentVersions.agentName,
          userId: documentVersions.userId,
          userName: documentVersions.userName,
          createdAt: documentVersions.createdAt,
        })
        .from(documentVersions)
        .where(eq(documentVersions.documentId, documentId))
        .orderBy(desc(documentVersions.version))
        .all();
      const current: DocumentVersionMeta = {
        version: doc.version,
        size: doc.size,
        agentId: doc.agentId,
        agentName: doc.agentName,
        userId: doc.userId,
        userName: doc.userName,
        createdAt: doc.updatedAt,
      };
      return [current, ...older];
    },

    /** Hard delete (versions cascade); records `document.deleted`, bumps the task's `updatedAt`, emits `task.changed`. */
    delete(documentId: string, actor?: Actor): void {
      ctx.mutate(() => {
        const doc = mustGetVisible(documentId);
        db.delete(taskDocuments).where(eq(taskDocuments.id, documentId)).run();
        db.update(tasks).set({ updatedAt: now() }).where(eq(tasks.id, doc.taskId)).run();
        deps.activity.record({
          projectId: doc.projectId,
          taskId: doc.taskId,
          subtaskId: doc.subtaskId,
          agentId: actor?.agentId,
          type: 'document.deleted',
          payload: { documentId, name: doc.name, subtaskId: doc.subtaskId },
        });
        emitTaskChanged(ctx, doc.projectId, doc.taskId);
      });
      touch(actor);
    },
  };
}
