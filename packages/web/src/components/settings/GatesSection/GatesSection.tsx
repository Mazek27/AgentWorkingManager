import {
  GATE_MODES,
  GATE_STEPS,
  type GateStep,
  type Project,
  REVIEW_FOCUSES,
  REVIEW_MODELS,
  REVIEW_SEVERITY_LEVELS,
} from '@awm/shared';
import type { FormEvent, ReactNode } from 'react';
import { useState } from 'react';
import { ApiError } from '@/api/client';
import { useUpdateProject } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox';
import { Input } from '@/components/ui/Input';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { Select } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Textarea';
import { buildGatesPatch, type GatesFormState, gatesToForm } from './gatesForm';

const STEP_LABEL: Record<GateStep, string> = {
  push: 'git push',
  'pr-create': 'gh pr create',
  'pr-merge': 'gh pr merge',
};
const FOCUS_LABEL = { security: 'Security', correctness: 'Correctness', any: 'Anything' } as const;
const MODEL_OPTIONS = [
  { value: '', label: 'Auto (by diff size)' },
  ...REVIEW_MODELS.map((m) => ({ value: m, label: m })),
];
const SEVERITY_OPTIONS = REVIEW_SEVERITY_LEVELS.map((v) => ({ value: v, label: v }));
const MODE_LABEL = { warn: 'Warn', block: 'Block' } as const;

function Field({
  id,
  label,
  hint,
  problem,
  children,
}: {
  id: string;
  label: string;
  hint?: ReactNode;
  problem?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-semibold">
        {label}
      </label>
      {children}
      {hint && <p className="text-xs text-muted">{hint}</p>}
      {problem && (
        <p id={`${id}-error`} role="alert" className="text-xs text-red-text">
          {problem}
        </p>
      )}
    </div>
  );
}

/** The Gates form: local state from `project.gates`; `onSave` gets the changed keys only. */
export function GatesForm({
  project,
  pending,
  error,
  onSave,
}: {
  project: Project;
  pending: boolean;
  error: unknown;
  onSave: (patch: ReturnType<typeof buildGatesPatch>['patch'], done: () => void) => void;
}) {
  const current = project.gates;
  const [form, setForm] = useState<GatesFormState>(() => gatesToForm(current));
  const [saved, setSaved] = useState(false);
  const set = <K extends keyof GatesFormState>(key: K, value: GatesFormState[K]) => {
    setSaved(false);
    setForm((f) => ({ ...f, [key]: value }));
  };

  const { patch, problems } = buildGatesPatch(current, form);
  const dirty = Object.keys(patch).length > 0;
  const invalid = Object.keys(problems).length > 0;
  const dim = form.enabled ? '' : 'opacity-60';
  const p = (k: keyof GatesFormState) => ({
    'aria-invalid': problems[k] ? true : undefined,
    'aria-describedby': problems[k] ? `gt-${k}-error` : undefined,
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!dirty || invalid) return;
    onSave(patch, () => setSaved(true));
  };

  const glob = (k: 'protectedPaths' | 'ignorePaths' | 'testPathPatterns', label: string, hint: string) => (
    <Field id={`gt-${k}`} label={label} hint={hint} problem={problems[k]}>
      <Textarea id={`gt-${k}`} mono rows={3} value={form[k]} onChange={(e) => set(k, e.target.value)} {...p(k)} />
    </Field>
  );

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" aria-label="Gate settings">
      <label className="inline-flex items-center gap-2 text-sm font-semibold">
        <Checkbox id="gt-enabled" checked={form.enabled} onCheckedChange={(v) => set('enabled', v === true)} />
        Run gates
      </label>

      <div className={`flex flex-col gap-4 ${dim}`}>
        <Field
          id="gt-mode"
          label="Mode"
          hint="Warn: failing gates are reported and the command goes ahead. Block: the command is stopped until the gates pass."
        >
          <SegmentedControl
            aria-label="Gate mode"
            options={GATE_MODES.map((m) => ({ id: m, label: MODE_LABEL[m] }))}
            value={form.mode}
            onChange={(m) => set('mode', m)}
            className="self-start"
          />
        </Field>

        <fieldset className="flex flex-col gap-1.5">
          <legend className="mb-1 text-sm font-semibold">Run before</legend>
          {GATE_STEPS.map((s) => (
            <label key={s} className="inline-flex items-center gap-2 text-sm">
              <Checkbox
                id={`gt-step-${s}`}
                checked={form.steps.includes(s)}
                onCheckedChange={(v) =>
                  set('steps', v === true ? [...form.steps, s] : form.steps.filter((x) => x !== s))
                }
              />
              <code className="text-[13px]">{STEP_LABEL[s]}</code>
            </label>
          ))}
        </fieldset>

        <Field
          id="gt-baseBranch"
          label="Base branch"
          hint="The branch the diff is measured against."
          problem={problems.baseBranch}
        >
          <Input
            id="gt-baseBranch"
            value={form.baseBranch}
            placeholder="auto (origin/HEAD)"
            onChange={(e) => set('baseBranch', e.target.value)}
            {...p('baseBranch')}
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="gt-maxLines" label="Max changed lines" hint="Empty: no limit." problem={problems.maxLines}>
            <Input
              id="gt-maxLines"
              type="number"
              min={1}
              step={1}
              value={form.maxLines}
              onChange={(e) => set('maxLines', e.target.value)}
              {...p('maxLines')}
            />
          </Field>
          <Field id="gt-maxFiles" label="Max changed files" hint="Empty: no limit." problem={problems.maxFiles}>
            <Input
              id="gt-maxFiles"
              type="number"
              min={1}
              step={1}
              value={form.maxFiles}
              onChange={(e) => set('maxFiles', e.target.value)}
              {...p('maxFiles')}
            />
          </Field>
        </div>

        {glob(
          'protectedPaths',
          'Protected paths',
          'One glob per line. A change to a matching file fails the gate, e.g. deploy/**',
        )}
        {glob(
          'ignorePaths',
          'Ignored for size',
          'One glob per line. Matching files do not count towards the line and file limits (lockfiles).',
        )}
        {glob('testPathPatterns', 'Test file patterns', 'One glob per line. What counts as a test file.')}

        <label className="inline-flex items-center gap-2 text-sm font-semibold">
          <Checkbox
            id="gt-requireTestChange"
            checked={form.requireTestChange}
            onCheckedChange={(v) => set('requireTestChange', v === true)}
          />
          Require a test change alongside code changes
        </label>

        <Field
          id="gt-buildCommand"
          label="Build command"
          hint="Runs on the agent's machine. Only admins can change it."
          problem={problems.buildCommand}
        >
          <Input
            id="gt-buildCommand"
            mono
            value={form.buildCommand}
            placeholder="none"
            onChange={(e) => set('buildCommand', e.target.value)}
            {...p('buildCommand')}
          />
        </Field>
        <Field
          id="gt-testCommand"
          label="Test command"
          hint="Runs on the agent's machine. Only admins can change it."
          problem={problems.testCommand}
        >
          <Input
            id="gt-testCommand"
            mono
            value={form.testCommand}
            placeholder="none"
            onChange={(e) => set('testCommand', e.target.value)}
            {...p('testCommand')}
          />
        </Field>
        <Field
          id="gt-commandTimeoutSec"
          label="Command timeout (seconds)"
          hint="Per build / test command."
          problem={problems.commandTimeoutSec}
        >
          <Input
            id="gt-commandTimeoutSec"
            type="number"
            className="sm:w-40"
            min={10}
            max={3600}
            step={1}
            value={form.commandTimeoutSec}
            onChange={(e) => set('commandTimeoutSec', e.target.value)}
            {...p('commandTimeoutSec')}
          />
        </Field>
      </div>

      <fieldset className="flex flex-col gap-4 border-t border-line pt-4" aria-label="Review gate settings">
        <legend className="mb-2 text-sm font-semibold">Review</legend>
        <p className="text-xs text-muted">
          The agent runs /awm:awm-review; the plugin checks the verdict before the selected steps. Needs gates enabled.
        </p>
        <label className="inline-flex items-center gap-2 text-sm font-semibold">
          <Checkbox
            id="gt-reviewEnabled"
            checked={form.reviewEnabled}
            onCheckedChange={(v) => set('reviewEnabled', v === true)}
          />
          Require a second-model review
        </label>
        <div className={`flex flex-col gap-4 ${form.reviewEnabled ? '' : 'opacity-60'}`}>
          <Field id="gt-reviewFocus" label="Focus">
            <SegmentedControl
              aria-label="Review focus"
              options={REVIEW_FOCUSES.map((f) => ({ id: f, label: FOCUS_LABEL[f] }))}
              value={form.reviewFocus}
              onChange={(f) => set('reviewFocus', f)}
              className="self-start"
            />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="gt-reviewModel" label="Model">
              <Select
                id="gt-reviewModel"
                aria-label="Review model"
                value={form.reviewModel}
                onValueChange={(v) => set('reviewModel', v as GatesFormState['reviewModel'])}
                options={MODEL_OPTIONS}
              />
            </Field>
            <Field
              id="gt-reviewMaxSeverity"
              label="Tolerated severity"
              hint="Highest severity of a confirmed finding that still passes"
            >
              <Select
                id="gt-reviewMaxSeverity"
                aria-label="Tolerated severity"
                value={form.reviewMaxSeverity}
                onValueChange={(v) => set('reviewMaxSeverity', v as GatesFormState['reviewMaxSeverity'])}
                options={SEVERITY_OPTIONS}
              />
            </Field>
          </div>
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1 text-sm font-semibold">Review before</legend>
            {GATE_STEPS.map((s) => (
              <label key={s} className="inline-flex items-center gap-2 text-sm">
                <Checkbox
                  id={`gt-review-step-${s}`}
                  checked={form.reviewSteps.includes(s)}
                  onCheckedChange={(v) =>
                    set('reviewSteps', v === true ? [...form.reviewSteps, s] : form.reviewSteps.filter((x) => x !== s))
                  }
                />
                <code className="text-[13px]">{STEP_LABEL[s]}</code>
              </label>
            ))}
          </fieldset>
        </div>
      </fieldset>

      <MutationError error={error} />
      {error instanceof ApiError && error.status === 403 && error.message.includes('gate commands') && (
        <p className="text-sm text-muted">
          Nothing was saved. Only an admin can change the build and test commands; on a board without sign-in, only a
          browser on the board host can. Restore those two fields to save the other settings.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" disabled={!dirty || invalid || pending}>
          {pending ? 'Saving...' : 'Save'}
        </Button>
        {saved && !dirty && (
          <span role="status" className="text-[13px] text-muted">
            Saved.
          </span>
        )}
      </div>
    </form>
  );
}

/**
 * "Gates" section of the project Settings: `Project.gates`, the checks the plugin runs before `git push` /
 * `gh pr create` / `gh pr merge` on the task's branch. Saves only the changed keys with `PATCH /api/projects/:id`;
 * the server answers 403 to a non-admin who changes the build / test command.
 */
export function GatesSection({ project }: { project: Project }) {
  const update = useUpdateProject();
  return (
    <SectionCard
      id="gates"
      title="Gates"
      intro="Checks the plugin runs before git push / gh pr create / gh pr merge on the task's branch."
    >
      <GatesForm
        project={project}
        pending={update.isPending}
        error={update.error}
        onSave={(patch, done) => update.mutate({ id: project.id, patch: { gates: patch } }, { onSuccess: done })}
      />
    </SectionCard>
  );
}
