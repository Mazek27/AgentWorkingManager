import { SCHEDULE_TITLE_MAX, type Schedule } from '@awm/shared';
import { useState } from 'react';
import {
  useCreateSchedule,
  useDeleteSchedule,
  useLabels,
  useMilestones,
  useTemplates,
  useUpdateSchedule,
} from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { NamedEntityForm } from '@/components/common/NamedEntityForm';
import { NameField } from '@/components/common/NameField';
import { Input } from '@/components/ui/Input';
import { MultiSelect } from '@/components/ui/MultiSelect';
import { Select, type SelectOption } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Textarea';
import {
  browserTimeZone,
  canSubmitSchedule,
  emptyScheduleForm,
  previewRuns,
  type ScheduleFormState,
  scheduleFormFrom,
  toCreateScheduleInput,
  toScheduleUpdatePatch,
} from '@/lib/projects/schedules';
import { NextRunsPreview } from './NextRunsPreview';

export interface ScheduleFormProps {
  projectId: string;
  /** null = create. */
  schedule: Schedule | null;
  onDone: () => void;
}

const CRON_HINT =
  'minute hour day-of-month month day-of-week, e.g. 0 9 * * 1 = Mondays 09:00; also @daily, @weekly, @monthly.';

/**
 * Create / edit / delete form of a recurring-task schedule (Settings tab, "Recurring tasks"; 409 on a taken name
 * shown inline). The next 3 runs are previewed live with the shared cron module, in the schedule's time zone.
 */
export function ScheduleForm({ projectId, schedule, onDone }: ScheduleFormProps) {
  const create = useCreateSchedule(projectId);
  const update = useUpdateSchedule();
  const remove = useDeleteSchedule();
  const templates = useTemplates(projectId);
  const milestones = useMilestones(projectId);
  const projectLabels = useLabels(projectId).data ?? [];
  const [s, setState] = useState<ScheduleFormState>(() =>
    schedule ? scheduleFormFrom(schedule) : emptyScheduleForm(browserTimeZone()),
  );
  const set = (patch: Partial<ScheduleFormState>) => setState((prev) => ({ ...prev, ...patch }));
  const preview = previewRuns(s.cron, s.timezone, new Date());
  const error = create.error ?? update.error ?? remove.error;

  // The current value stays selectable even before the lists load (or after it was renamed elsewhere).
  const options = (names: string[] | undefined, current: string): Array<SelectOption> => {
    const all = new Set(names ?? []);
    if (current) all.add(current);
    return [
      { value: '', label: 'None' },
      ...[...all].sort((a, b) => a.localeCompare(b)).map((n) => ({ value: n, label: n })),
    ];
  };

  // Labels (names); a stored one stays listed even before the list loads.
  const labelOptions = [...new Set([...projectLabels.map((l) => l.name), ...s.labels])].map((n) => ({
    value: n,
    label: n,
  }));

  const submit = () => {
    if (schedule) {
      const patch = toScheduleUpdatePatch(s, schedule);
      if (Object.keys(patch).length === 0) return onDone();
      update.mutate({ id: schedule.id, projectId, patch }, { onSuccess: onDone });
    } else {
      create.mutate(toCreateScheduleInput(s), { onSuccess: onDone });
    }
  };

  return (
    <NamedEntityForm
      onSubmit={submit}
      submitLabel={schedule ? 'Save' : 'Create schedule'}
      canSubmit={canSubmitSchedule(s, preview)}
      pending={create.isPending || update.isPending || remove.isPending}
      error={error}
      onBack={onDone}
      deletion={
        schedule
          ? {
              title: 'Delete schedule',
              description: `Delete schedule "${schedule.name}"? Tasks it already created stay.`,
              mutation: remove,
              onConfirm: (close) =>
                remove.mutate(
                  { id: schedule.id, projectId },
                  {
                    onSuccess: () => {
                      close();
                      onDone();
                    },
                  },
                ),
            }
          : undefined
      }
    >
      <NameField
        id="sch-name"
        value={s.name}
        onChange={(name) => set({ name })}
        maxLength={80}
        placeholder="Dependency update"
        error={error}
      />
      <FormField id="sch-title" label="Task title" hint="Each run appends its date, e.g. Dependency update 2026-10-13.">
        <Input
          id="sch-title"
          value={s.title}
          onChange={(e) => set({ title: e.target.value })}
          maxLength={SCHEDULE_TITLE_MAX}
          required
        />
      </FormField>
      <div className="grid gap-3 sm:grid-cols-[1fr_1fr]">
        <FormField id="sch-cron" label="Cron" hint={CRON_HINT} error={preview.error ?? undefined}>
          <Input
            id="sch-cron"
            className="font-mono"
            value={s.cron}
            onChange={(e) => set({ cron: e.target.value })}
            maxLength={200}
            required
            aria-invalid={preview.error ? true : undefined}
            aria-describedby={preview.error ? 'sch-cron-error' : undefined}
          />
        </FormField>
        <FormField id="sch-tz" label="Time zone" hint="IANA name, e.g. UTC or Europe/Warsaw.">
          <Input
            id="sch-tz"
            value={s.timezone}
            onChange={(e) => set({ timezone: e.target.value })}
            maxLength={64}
            required
          />
        </FormField>
      </div>
      <NextRunsPreview runs={preview.runs} timeZone={s.timezone} enabled={s.enabled} />
      <FormField id="sch-desc" label="Task description (optional)">
        <Textarea
          id="sch-desc"
          rows={3}
          value={s.description}
          onChange={(e) => set({ description: e.target.value })}
          maxLength={10000}
        />
      </FormField>
      <div className="grid gap-3 sm:grid-cols-[1fr_1fr]">
        <FormField id="sch-template" label="Template (steps)">
          <Select
            id="sch-template"
            value={s.template}
            onValueChange={(template) => set({ template })}
            options={options(
              templates.data?.map((t) => t.name),
              s.template,
            )}
          />
        </FormField>
        <FormField id="sch-milestone" label="Milestone">
          <Select
            id="sch-milestone"
            value={s.milestone}
            onValueChange={(milestone) => set({ milestone })}
            options={options(
              milestones.data?.map((m) => m.name),
              s.milestone,
            )}
          />
        </FormField>
      </div>
      {labelOptions.length > 0 && (
        <FormField
          id="sch-labels"
          label="Labels (optional)"
          hint="Added to every task this schedule creates (with the template's labels)."
        >
          <MultiSelect
            id="sch-labels"
            aria-label="Schedule labels"
            options={labelOptions}
            value={s.labels}
            onValueChange={(labels) => set({ labels })}
            placeholder="No labels"
            noun="label"
          />
        </FormField>
      )}
      <label className="inline-flex items-center gap-2 text-sm">
        <input type="checkbox" checked={s.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
        Enabled (unchecked = paused; "Run now" still works)
      </label>
    </NamedEntityForm>
  );
}
