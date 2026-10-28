import type { Project } from '@awm/shared';
import type { FormEvent } from 'react';
import { useState } from 'react';
import { useUpdateProject } from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { MutationError } from '@/components/common/MutationError';
import { parseBudget } from '@/components/task/PropertyCard/BudgetValue';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';

/**
 * Default budget per task in USD (CONTRACT "Budgets") -> `PATCH /api/projects/:id` with `{ budgetUsd }`. Empty clears it.
 * Tasks warn (note + activity) at 80% and 100% of their effective budget; a task's own budget overrides this default.
 * Rendered as a hairline-separated block inside General.
 */
export function ProjectBudgetForm({ project }: { project: Project }) {
  const update = useUpdateProject();
  const current = project.budgetUsd ?? null;
  const [text, setText] = useState(current == null ? '' : String(current));
  const [saved, setSaved] = useState(false);
  const parsed = parseBudget(text);
  const dirty = parsed !== current;
  const invalid = parsed === undefined;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (invalid || !dirty) return;
    update.mutate(
      { id: project.id, patch: { budgetUsd: parsed } },
      {
        onSuccess: (p) => {
          setText(p.budgetUsd == null ? '' : String(p.budgetUsd));
          setSaved(true);
        },
      },
    );
  };

  return (
    <div id="project-budget" className="flex flex-col gap-3 border-t border-divider pt-4">
      <h3 className="text-[15px] font-semibold">Budget</h3>
      <form onSubmit={submit} className="flex flex-col gap-3.5" aria-label="Project budget">
        <FormField
          id="g-budget"
          label="Default budget per task (USD)"
          labelVariant="strong"
          hint="Warns on the task at 80% and 100% of its measured cost (a note only; never blocks). A task's own budget overrides it. Empty = no default."
          error={invalid ? 'Use a positive number.' : undefined}
        >
          <Input
            id="g-budget"
            type="number"
            inputMode="decimal"
            className="w-28"
            min={0}
            step="any"
            placeholder="none"
            value={text}
            onChange={(e) => {
              setSaved(false);
              update.reset();
              setText(e.target.value);
            }}
            aria-invalid={invalid || undefined}
          />
        </FormField>
        <MutationError error={update.error} />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" disabled={!dirty || invalid || update.isPending}>
            {update.isPending ? 'Saving...' : 'Save budget'}
          </Button>
          {saved && !dirty && (
            <span role="status" className="text-[13px] text-muted">
              Saved.
            </span>
          )}
        </div>
      </form>
    </div>
  );
}
