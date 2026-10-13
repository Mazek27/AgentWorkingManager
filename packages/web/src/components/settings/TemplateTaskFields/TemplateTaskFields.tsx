import { MAX_CRITERIA_PER_TASK, type Estimate, type Priority } from '@awm/shared';
import { FormField } from '@/components/common/FormField';
import { EstimateSelect } from '@/components/tasks/EstimateSelect';
import { PrioritySelect } from '@/components/tasks/PrioritySelect';
import { Textarea } from '@/components/ui/Textarea';

export interface TemplateTaskFieldsProps {
  taskDescription: string;
  onTaskDescriptionChange: (v: string) => void;
  /** Raw textarea text, one criterion per line. */
  criteria: string;
  onCriteriaChange: (v: string) => void;
  criteriaCount: number;
  priority: Priority | null;
  onPriorityChange: (v: Priority | null) => void;
  estimate: Estimate | null;
  onEstimateChange: (v: Estimate | null) => void;
}

/** The task-level defaults of a template: description, acceptance criteria, priority and estimate. */
export function TemplateTaskFields(p: TemplateTaskFieldsProps) {
  const tooMany = p.criteriaCount > MAX_CRITERIA_PER_TASK;
  return (
    <>
      <FormField
        id="tpl-task-desc"
        label="Task description (Markdown)"
        hint="Used when a task is created from this template without its own description."
      >
        <Textarea
          id="tpl-task-desc"
          rows={4}
          maxLength={10000}
          value={p.taskDescription}
          onChange={(e) => p.onTaskDescriptionChange(e.target.value)}
        />
      </FormField>
      <FormField
        id="tpl-criteria"
        label={`Acceptance criteria (one per line, max ${MAX_CRITERIA_PER_TASK})`}
        error={tooMany ? `At most ${MAX_CRITERIA_PER_TASK} criteria.` : undefined}
      >
        <Textarea
          id="tpl-criteria"
          rows={4}
          value={p.criteria}
          onChange={(e) => p.onCriteriaChange(e.target.value)}
          aria-invalid={tooMany || undefined}
          aria-describedby={tooMany ? 'tpl-criteria-error' : undefined}
        />
      </FormField>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <FormField id="tpl-priority" label="Priority (optional)">
          <PrioritySelect id="tpl-priority" noneLabel="Default" value={p.priority} onValueChange={p.onPriorityChange} />
        </FormField>
        <FormField id="tpl-estimate" label="Estimate (optional)">
          <EstimateSelect id="tpl-estimate" value={p.estimate} onValueChange={p.onEstimateChange} />
        </FormField>
      </div>
    </>
  );
}
