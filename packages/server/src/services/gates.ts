import { eq } from 'drizzle-orm';
import { formatGateNote, type GateCheck, type RecordGateCheckInput } from '@awm/shared';
import { tasks } from '../db/schema.js';
import { now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import type { NoteEntriesService } from './note-entries.js';
import { mustGetLiveTaskRef } from './task-queries.js';

export type GatesService = ReturnType<typeof createGatesService>;

export interface RecordGateCheckResult {
  gateCheck: GateCheck;
  /** True when the stored check already had the same sha, step, dirty flag, results and commands: nothing was written. */
  unchanged: boolean;
  /** The note entry written for this check; null when `unchanged`. */
  noteEntryId: string | null;
}

const sameResults = (a: GateCheck['results'], b: GateCheck['results']): boolean =>
  a.length === b.length && a.every((r, i) => r.gate === b[i]!.gate && r.status === b[i]!.status && r.detail === b[i]!.detail);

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
     * revive tasks).
     */
    recordCheck(taskId: string, input: RecordGateCheckInput, actor?: Actor): RecordGateCheckResult {
      const result = ctx.mutate(() => {
        const ref = mustGetLiveTaskRef(db, taskId);
        const stored = db.select({ gateCheck: tasks.gateCheck }).from(tasks).where(eq(tasks.id, taskId)).get()?.gateCheck ?? null;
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
        ctx.emit({ type: 'task.changed', projectId: ref.projectId, taskId });
        return { gateCheck: check, unchanged: false, noteEntryId: entry.id };
      });
      // A replayed hook write must not make its agent look live.
      if (actor?.agentId && !actor.replayed) deps.agents.touch(actor.agentId);
      return result;
    },
  };
}
