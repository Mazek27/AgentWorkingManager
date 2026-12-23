import { AGENT_CLEANUP_IDLE_MAX, AGENT_CLEANUP_IDLE_MIN, type AgentCleanup, type Project } from '@awm/shared';
import type { FormEvent } from 'react';
import { useState } from 'react';
import { useUpdateProject } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';

/** The minutes field as typed; null when it is not a whole number within the server's bounds. */
export function parseIdleMinutes(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const n = Number(text);
  return n >= AGENT_CLEANUP_IDLE_MIN && n <= AGENT_CLEANUP_IDLE_MAX ? n : null;
}

/**
 * "Agents" section of the project Settings: the self-cleaning agent list (`Project.agentCleanup`, CONTRACT
 * "Agent cleanup"). Removed agents only leave the Agents list: they return once they hold an open task again or
 * re-register, nothing is deleted. Saves the changed fields with `PATCH /api/projects/:id`.
 */
export function AgentCleanupSection({ project }: { project: Project }) {
  const update = useUpdateProject();
  const current = project.agentCleanup;
  const [enabled, setEnabled] = useState(current.enabled);
  const [minutes, setMinutes] = useState(String(current.idleMinutes));
  const [onTaskDone, setOnTaskDone] = useState(current.onTaskDone);
  const [saved, setSaved] = useState(false);

  const parsed = parseIdleMinutes(minutes);
  const problem =
    parsed === null ? `Enter a whole number of minutes (${AGENT_CLEANUP_IDLE_MIN}-${AGENT_CLEANUP_IDLE_MAX}).` : null;
  const patch: Partial<AgentCleanup> = {};
  if (enabled !== current.enabled) patch.enabled = enabled;
  if (parsed !== null && parsed !== current.idleMinutes) patch.idleMinutes = parsed;
  if (onTaskDone !== current.onTaskDone) patch.onTaskDone = onTaskDone;
  const dirty = Object.keys(patch).length > 0;
  const blocked = problem !== null && enabled;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!dirty || blocked) return;
    update.mutate({ id: project.id, patch: { agentCleanup: patch } }, { onSuccess: () => setSaved(true) });
  };

  return (
    <SectionCard
      id="agents"
      title="Agents"
      intro="Keep the Agents list tidy. Removed agents disappear from the list but come back automatically when they take on a task again or re-register; nothing is deleted. An idle agent still holding an unfinished task stays listed until the task is unassigned or finished."
    >
      <form onSubmit={submit} className="flex flex-col gap-3" aria-label="Agent cleanup settings">
        <label className="inline-flex items-center gap-2 text-sm font-semibold">
          <input
            id="ac-enabled"
            type="checkbox"
            checked={enabled}
            onChange={(e) => {
              setSaved(false);
              setEnabled(e.target.checked);
            }}
          />
          Automatically clean up the agent list
        </label>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label htmlFor="ac-minutes" className={enabled ? '' : 'text-muted'}>
            Remove agents after
          </label>
          <Input
            id="ac-minutes"
            type="number"
            inline
            className="w-24"
            min={AGENT_CLEANUP_IDLE_MIN}
            max={AGENT_CLEANUP_IDLE_MAX}
            step={1}
            value={minutes}
            disabled={!enabled}
            onChange={(e) => {
              setSaved(false);
              setMinutes(e.target.value);
            }}
            aria-invalid={blocked || undefined}
            aria-describedby={blocked ? 'ac-minutes-error' : undefined}
          />
          <span className={enabled ? '' : 'text-muted'}>minutes of inactivity</span>
        </div>
        {blocked && (
          <p id="ac-minutes-error" role="alert" className="text-xs text-red-text">
            {problem}
          </p>
        )}
        <label className={`inline-flex items-center gap-2 text-sm ${enabled ? '' : 'text-muted'}`}>
          <input
            id="ac-task-done"
            type="checkbox"
            checked={onTaskDone}
            disabled={!enabled}
            onChange={(e) => {
              setSaved(false);
              setOnTaskDone(e.target.checked);
            }}
          />
          Also when the agent&apos;s task is done (and it has no other open tasks)
        </label>
        <MutationError error={update.error} />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" disabled={!dirty || blocked || update.isPending}>
            {update.isPending ? 'Saving...' : 'Save changes'}
          </Button>
          {saved && !dirty && (
            <span role="status" className="text-[13px] text-muted">
              Saved.
            </span>
          )}
        </div>
      </form>
    </SectionCard>
  );
}
