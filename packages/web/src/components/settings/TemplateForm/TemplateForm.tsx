import { useState } from 'react';
import { MAX_CRITERIA_PER_TASK, TEMPLATE_STEPS_MAX, type Estimate, type Priority, type TaskTemplate } from '@awm/shared';
import { useCreateTemplate, useDeleteTemplate, useLabels, useUpdateTemplate } from '@/api/queries';
import { splitLines } from '@/lib/format';
import { FormField } from '@/components/common/FormField';
import { NameField } from '@/components/common/NameField';
import { NamedEntityForm } from '@/components/common/NamedEntityForm';
import { Input } from '@/components/ui/Input';
import { MultiSelect } from '@/components/ui/MultiSelect';
import { Textarea } from '@/components/ui/Textarea';
import { TemplateTaskFields } from '@/components/settings/TemplateTaskFields';

export interface TemplateFormProps {
  projectId: string;
  /** null = create. */
  template: TaskTemplate | null;
  onDone: () => void;
}

/**
 * Create / edit / delete form of a task template (Settings tab, Templates section; 409 on a taken name shown inline).
 * "Labels" (names; shown when the project has labels) are added to tasks created from the template.
 */
export function TemplateForm({ projectId, template, onDone }: TemplateFormProps) {
  const create = useCreateTemplate(projectId);
  const update = useUpdateTemplate();
  const remove = useDeleteTemplate();
  const projectLabels = useLabels(projectId).data ?? [];
  const [name, setName] = useState(template?.name ?? '');
  const [description, setDescription] = useState(template?.description ?? '');
  const [steps, setSteps] = useState((template?.subtasks ?? []).join('\n'));
  const [labels, setLabels] = useState<string[]>(template?.labels ?? []);
  const [taskDescription, setTaskDescription] = useState(template?.taskDescription ?? '');
  const [criteria, setCriteria] = useState((template?.criteria ?? []).join('\n'));
  const [priority, setPriority] = useState<Priority | null>(template?.priority ?? null);
  const [estimate, setEstimate] = useState<Estimate | null>(template?.estimate ?? null);
  const lines = splitLines(steps);
  const criteriaLines = splitLines(criteria);
  const error = create.error ?? update.error ?? remove.error;
  const tooMany = lines.length > TEMPLATE_STEPS_MAX;
  const tooManyCriteria = criteriaLines.length > MAX_CRITERIA_PER_TASK;
  const labelOptions = projectLabels.map((l) => ({ value: l.name, label: l.name }));

  const submit = () => {
    const n = name.trim();
    const d = description.trim();
    const td = taskDescription.trim();
    if (template) {
      update.mutate(
        { id: template.id, projectId, patch: {
            name: n,
            description: d || null,
            subtasks: lines,
            labels,
            taskDescription: td || null,
            criteria: criteriaLines,
            priority,
            estimate,
          },
        },
        { onSuccess: onDone },
      );
    } else {
      create.mutate(
        {
          name: n,
          ...(d ? { description: d } : {}),
          subtasks: lines,
          ...(labels.length ? { labels } : {}),
          ...(td ? { taskDescription: td } : {}),
          ...(criteriaLines.length ? { criteria: criteriaLines } : {}),
          ...(priority ? { priority } : {}),
          ...(estimate !== null ? { estimate } : {}),
        },
        { onSuccess: onDone },
      );
    }
  };

  return (
    <NamedEntityForm
      onSubmit={submit}
      submitLabel={template ? 'Save' : 'Create template'}
      canSubmit={name.trim() !== '' && lines.length > 0 && !tooMany && !tooManyCriteria}
      pending={create.isPending || update.isPending || remove.isPending}
      error={error}
      onBack={onDone}
      deletion={
        template
          ? {
              title: 'Delete template',
              description: `Delete template "${template.name}"? Tasks created from it are not changed.`,
              mutation: remove,
              onConfirm: (close) =>
                remove.mutate(
                  { id: template.id, projectId },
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
      <NameField id="tpl-name" value={name} onChange={setName} maxLength={50} placeholder="feature" error={error} />
      <FormField id="tpl-desc" label="Description (optional)">
        <Input id="tpl-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} />
      </FormField>
      <FormField
        id="tpl-steps"
        label={`Steps (one per line, max ${TEMPLATE_STEPS_MAX})`}
        error={tooMany ? `At most ${TEMPLATE_STEPS_MAX} steps.` : undefined}
      >
        <Textarea
          id="tpl-steps"
          rows={6}
          value={steps}
          onChange={(e) => setSteps(e.target.value)}
          placeholder={'Run tests\nUpdate docs\nTypecheck'}
          aria-invalid={tooMany || undefined}
          aria-describedby={tooMany ? 'tpl-steps-error' : undefined}
        />
      </FormField>
      <TemplateTaskFields
        taskDescription={taskDescription}
        onTaskDescriptionChange={setTaskDescription}
        criteria={criteria}
        onCriteriaChange={setCriteria}
        criteriaCount={criteriaLines.length}
        priority={priority}
        onPriorityChange={setPriority}
        estimate={estimate}
        onEstimateChange={setEstimate}
      />
      {(labelOptions.length > 0 || labels.length > 0) && (
        <FormField id="tpl-labels" label="Labels (optional)" hint="Added to every task created from this template.">
          <MultiSelect
            id="tpl-labels"
            aria-label="Template labels"
            options={labelOptions}
            value={labels}
            onValueChange={setLabels}
            placeholder="No labels"
            noun="label"
          />
        </FormField>
      )}
    </NamedEntityForm>
  );
}
