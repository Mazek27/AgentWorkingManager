import {
  AUTO_RESUME_ATTEMPTS_MAX,
  AUTO_RESUME_ATTEMPTS_MIN,
  AUTO_RESUME_DELAY_MAX,
  AUTO_RESUME_DELAY_MIN,
  type AutoResumeSettings,
  type Project,
} from '@awm/shared';
import type { FormEvent } from 'react';
import { useState } from 'react';
import { useUpdateProject } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Switch } from '@/components/ui/Switch';

/** A whole number within [min, max] as typed; null otherwise. */
export function parseWholeNumber(text: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const n = Number(text);
  return n >= min && n <= max ? n : null;
}

/**
 * "Auto-resume" section of the project Settings (`Project.autoResume`, orphan auto-resume): a stale agent's
 * in-progress task is handed to a running `awm worker`. Saves the changed fields with `PATCH /api/projects/:id`.
 */
export function AutoResumeSection({ project }: { project: Project }) {
  const update = useUpdateProject();
  const current = project.autoResume;
  const [enabled, setEnabled] = useState(current.enabled);
  const [delay, setDelay] = useState(String(current.delayMin));
  const [attempts, setAttempts] = useState(String(current.maxAttempts));
  const [saved, setSaved] = useState(false);

  const delayParsed = parseWholeNumber(delay, AUTO_RESUME_DELAY_MIN, AUTO_RESUME_DELAY_MAX);
  const attemptsParsed = parseWholeNumber(attempts, AUTO_RESUME_ATTEMPTS_MIN, AUTO_RESUME_ATTEMPTS_MAX);
  const patch: Partial<AutoResumeSettings> = {};
  if (enabled !== current.enabled) patch.enabled = enabled;
  if (delayParsed !== null && delayParsed !== current.delayMin) patch.delayMin = delayParsed;
  if (attemptsParsed !== null && attemptsParsed !== current.maxAttempts) patch.maxAttempts = attemptsParsed;
  const dirty = Object.keys(patch).length > 0;
  const blocked = (delayParsed === null || attemptsParsed === null) && enabled;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!dirty || blocked) return;
    update.mutate({ id: project.id, patch: { autoResume: patch } }, { onSuccess: () => setSaved(true) });
  };
  const changed = (set: (v: string) => void) => (e: { target: { value: string } }) => {
    setSaved(false);
    set(e.target.value);
  };

  return (
    <SectionCard
      id="auto-resume"
      title="Auto-resume"
      intro="When the agent holding an in-progress task goes stale for longer than the delay, AWM hands the task to a running `awm worker` (its marker label) to resume it. After the max attempts it stops and leaves a note. It never asks you."
    >
      <form onSubmit={submit} className="flex flex-col gap-3" aria-label="Auto-resume settings">
        <label className="inline-flex items-center gap-2 text-sm font-semibold">
          <Switch
            id="ar-enabled"
            checked={enabled}
            onCheckedChange={(v) => {
              setSaved(false);
              setEnabled(v);
            }}
          />
          Enabled
        </label>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label htmlFor="ar-delay" className={enabled ? '' : 'text-muted'}>
            Delay (minutes)
          </label>
          <Input
            id="ar-delay"
            type="number"
            inline
            className="w-24"
            min={AUTO_RESUME_DELAY_MIN}
            max={AUTO_RESUME_DELAY_MAX}
            step={1}
            value={delay}
            disabled={!enabled}
            onChange={changed(setDelay)}
            aria-invalid={(enabled && delayParsed === null) || undefined}
          />
          <label htmlFor="ar-attempts" className={enabled ? '' : 'text-muted'}>
            Max attempts
          </label>
          <Input
            id="ar-attempts"
            type="number"
            inline
            className="w-20"
            min={AUTO_RESUME_ATTEMPTS_MIN}
            max={AUTO_RESUME_ATTEMPTS_MAX}
            step={1}
            value={attempts}
            disabled={!enabled}
            onChange={changed(setAttempts)}
            aria-invalid={(enabled && attemptsParsed === null) || undefined}
          />
        </div>
        {blocked && (
          <p role="alert" className="text-xs text-red-text">
            Delay: whole minutes {AUTO_RESUME_DELAY_MIN}-{AUTO_RESUME_DELAY_MAX}; max attempts:{' '}
            {AUTO_RESUME_ATTEMPTS_MIN}-{AUTO_RESUME_ATTEMPTS_MAX}.
          </p>
        )}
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
