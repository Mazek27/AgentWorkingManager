import { type Estimate, type SubtaskModel, type TaskTemplate, TEMPLATE_STEPS_MAX } from '@awm/shared';
import { SubtaskModelSelect } from '@/components/task/SubtaskRow/SubtaskModelSelect';
import { EstimateSelect } from '@/components/tasks/EstimateSelect';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';

export interface StepRow {
  title: string;
  estimate: Estimate | null;
  model: SubtaskModel | null;
}

/** The editable rows of a template: `template.steps`, else (server without steps) the plain `subtasks` titles. */
export function stepRowsOf(
  template: (Pick<TaskTemplate, 'subtasks'> & Partial<Pick<TaskTemplate, 'steps'>>) | null,
): StepRow[] {
  if (!template) return [];
  if (template.steps)
    return template.steps.map((s) => ({ title: s.title, estimate: s.estimate ?? null, model: s.model ?? null }));
  return template.subtasks.map((title) => ({ title, estimate: null, model: null }));
}

/** Rows with a title, as the `subtasks` input of create / update (nulls omitted). */
export function stepSpecs(rows: StepRow[]): { title: string; estimate?: Estimate; model?: SubtaskModel }[] {
  return rows
    .filter((r) => r.title.trim() !== '')
    .map((r) => ({
      title: r.title.trim(),
      ...(r.estimate !== null ? { estimate: r.estimate } : {}),
      ...(r.model !== null ? { model: r.model } : {}),
    }));
}

/** Step rows of the template form: title input, estimate select, model select, remove button; "Add step" up to `TEMPLATE_STEPS_MAX`. */
export function TemplateStepRows({
  id,
  rows,
  onChange,
  invalid,
  describedBy,
}: {
  id: string;
  rows: StepRow[];
  onChange: (rows: StepRow[]) => void;
  invalid?: boolean;
  describedBy?: string;
}) {
  const set = (i: number, patch: Partial<StepRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div id={id} className="flex flex-col gap-1.5">
      {rows.map((row, i) => (
        <div key={i} className="flex flex-wrap items-center gap-1.5 sm:flex-nowrap">
          <Input
            aria-label={`Step ${i + 1} title`}
            value={row.title}
            maxLength={300}
            placeholder="Step title"
            className="min-w-0 flex-1 basis-full sm:basis-0"
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy}
            onChange={(e) => set(i, { title: e.target.value })}
          />
          <EstimateSelect
            aria-label={`Step ${i + 1} estimate`}
            size="sm"
            className="w-24 shrink-0"
            value={row.estimate}
            onValueChange={(estimate) => set(i, { estimate })}
          />
          <SubtaskModelSelect
            aria-label={`Step ${i + 1} model`}
            className="w-28 shrink-0"
            value={row.model}
            onValueChange={(model) => set(i, { model })}
          />
          <Button
            type="button"
            variant="subtle"
            className="ml-auto sm:ml-0"
            aria-label={`Remove step ${i + 1}`}
            onClick={() => onChange(rows.filter((_, j) => j !== i))}
          >
            Remove
          </Button>
        </div>
      ))}
      <div>
        <Button
          type="button"
          size="xs"
          disabled={rows.length >= TEMPLATE_STEPS_MAX}
          onClick={() => onChange([...rows, { title: '', estimate: null, model: null }])}
        >
          Add step
        </Button>
      </div>
    </div>
  );
}
