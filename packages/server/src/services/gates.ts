import {
  formatGateNote,
  formatReviewNote,
  type GateCheck,
  type RecordGateCheckInput,
  type ReviewRecord,
  type ReviewRecordInput,
} from '@awm/shared';
import { eq } from 'drizzle-orm';
import { projects, tasks } from '../db/schema.js';
import { now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import type { NoteEntriesService } from './note-entries.js';
import { emitTaskChanged } from './task-events.js';
import { mustGetLiveTaskRef } from './task-queries.js';

export type GatesService = ReturnType<typeof createGatesService>;

export interface RecordGateCheckResult {
  gateCheck: GateCheck;
  /** True when the stored check already had the same sha, step, dirty flag, results and commands: nothing was written. */
  unchanged: boolean;
  /** The note entry written for this check; null when `unchanged`. */
  noteEntryId: string | null;
}

export interface RecordReviewResult {
  /** The task's gate check with the review (a stub check when the task had none). */
  gateCheck: GateCheck;
  /** True when the stored review already had the same sha, dirty flag, verdict, focus, model, counts and maxSeverity. */
  unchanged: boolean;
  /** The note entry written for this review; null when `unchanged`. */
  noteEntryId: string | null;
}

/** The fields that make two review records the same review (the no-op rule of `recordReview`). */
const sameReview = (a: ReviewRecord, b: ReviewRecordInput): boolean =>
  a.sha === b.sha &&
  a.dirty === b.dirty &&
  a.verdict === b.verdict &&
  a.focus === b.focus &&
  a.model === b.model &&
  a.maxSeverity === b.maxSeverity &&
  a.counts.confirmed === b.counts.confirmed &&
  a.counts.uncertain === b.counts.uncertain &&
  a.counts.rejected === b.counts.rejected &&
  a.counts.filed === b.counts.filed;

const sameResults = (a: GateCheck['results'], b: GateCheck['results']): boolean =>
  a.length === b.length &&
  a.every((r, i) => r.gate === b[i]!.gate && r.status === b[i]!.status && r.detail === b[i]!.detail);

/** Same recorded commands (absent on both counts as the same). */
const sameCommands = (a: GateCheck['commands'], b: GateCheck['commands']): boolean =>
  (a?.build ?? null) === (b?.build ?? null) && (a?.test ?? null) === (b?.test ?? null) && !a === !b;

/**
 * Gate checks (CONTRACT "Gates"): the plugin evaluates the gates locally and records the outcome here. The server
 * computes `ok`, keeps the latest check on `tasks.gate_check`, writes a note entry and a `task.gate_checked` activity.
 */
export function createGatesService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; noteEntries: NoteEntriesService },
) {
  const { db } = ctx;
  return {
    /**
     * Records the check. An identical repeat (same sha, step, dirty, results and commands) is a no-op. Otherwise stores it,
     * adds a note entry (on `subtaskId` when given), records `task.gate_checked` and emits `task.changed`.
     * `updatedAt` is not bumped (a gate observation is not a change of the task; push retries must not reorder or
     * revive tasks). The stored `review` is carried over (the input has none).
     */
    recordCheck(taskId: string, input: RecordGateCheckInput, actor?: Actor): RecordGateCheckResult {
      const result = ctx.mutate(() => {
        const ref = mustGetLiveTaskRef(db, taskId);
        const stored =
          db.select({ gateCheck: tasks.gateCheck }).from(tasks).where(eq(tasks.id, taskId)).get()?.gateCheck ?? null;
        if (
          stored &&
          stored.sha === input.sha &&
          stored.step === input.step &&
          stored.dirty === input.dirty &&
          sameResults(stored.results, input.results) &&
          sameCommands(stored.commands, input.commands)
        ) {
          return { gateCheck: stored, unchanged: true, noteEntryId: null };
        }
        const { subtaskId, outputs, ...rest } = input;
        const check: GateCheck = { ...rest, ok: !input.results.some((r) => r.status === 'fail'), checkedAt: now() };
        // Carry-over: a gate check never wipes the review (only recordReview writes it).
        if (stored?.review) check.review = stored.review;
        // The note first: it validates `subtaskId` (NotFoundError) before anything is written.
        const entry = deps.noteEntries.add(taskId, { text: formatGateNote(check, outputs), subtaskId }, actor);
        db.update(tasks).set({ gateCheck: check }).where(eq(tasks.id, taskId)).run();
        deps.activity.record({
          projectId: ref.projectId,
          taskId,
          subtaskId: entry.subtaskId,
          agentId: actor?.agentId,
          type: 'task.gate_checked',
          payload: {
            ok: check.ok,
            step: check.step,
            sha: check.sha.slice(0, 7),
            base: check.base,
            failed: check.results.filter((r) => r.status === 'fail').map((r) => r.gate),
          },
        });
        emitTaskChanged(ctx, ref.projectId, taskId);
        return { gateCheck: check, unchanged: false, noteEntryId: entry.id };
      });
      // A replayed hook write must not make its agent look live.
      if (actor?.agentId && !actor.replayed) deps.agents.touch(actor.agentId);
      return result;
    },

    /**
     * Records a second-model review on `gateCheck.review` (CONTRACT "Gates", "Second-model review"). An identical
     * repeat (sameReview) is a no-op. Otherwise stores it (`reviewedAt` now, `agentId` the actor's), creating a stub
     * gate check when the task has none (`results: []`, step `manual`, ok true, sha / dirty of the review, base '',
     * the project's gate mode), adds a note entry, records `task.review_recorded` and emits `task.changed`.
     * `updatedAt` is not bumped (like recordCheck).
     */
    recordReview(taskId: string, input: ReviewRecordInput, actor?: Actor): RecordReviewResult {
      const result = ctx.mutate(() => {
        const ref = mustGetLiveTaskRef(db, taskId);
        const stored =
          db.select({ gateCheck: tasks.gateCheck }).from(tasks).where(eq(tasks.id, taskId)).get()?.gateCheck ?? null;
        if (stored?.review && sameReview(stored.review, input))
          return { gateCheck: stored, unchanged: true, noteEntryId: null };
        const review: ReviewRecord = {
          reviewedAt: now(),
          sha: input.sha,
          dirty: input.dirty,
          verdict: input.verdict,
          focus: input.focus,
          model: input.model,
          level: input.level,
          counts: { ...input.counts },
          maxSeverity: input.maxSeverity,
          agentId: actor?.agentId ?? null,
        };
        let check: GateCheck;
        if (stored) check = { ...stored, review };
        else {
          const gates = db
            .select({ gates: projects.gates })
            .from(projects)
            .where(eq(projects.id, ref.projectId))
            .get()?.gates;
          check = {
            checkedAt: review.reviewedAt,
            step: 'manual',
            sha: review.sha,
            base: '',
            dirty: review.dirty,
            mode: gates?.mode === 'block' ? 'block' : 'warn',
            ok: true,
            results: [],
            review,
          };
        }
        const entry = deps.noteEntries.add(taskId, { text: formatReviewNote(review) }, actor);
        db.update(tasks).set({ gateCheck: check }).where(eq(tasks.id, taskId)).run();
        deps.activity.record({
          projectId: ref.projectId,
          taskId,
          agentId: actor?.agentId,
          type: 'task.review_recorded',
          payload: {
            verdict: review.verdict,
            sha: review.sha.slice(0, 7),
            focus: review.focus,
            model: review.model,
            confirmed: review.counts.confirmed,
            filed: review.counts.filed,
          },
        });
        emitTaskChanged(ctx, ref.projectId, taskId);
        return { gateCheck: check, unchanged: false, noteEntryId: entry.id };
      });
      if (actor?.agentId && !actor.replayed) deps.agents.touch(actor.agentId);
      return result;
    },
  };
}
