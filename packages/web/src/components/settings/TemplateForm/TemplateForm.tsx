import {
  type Estimate,
  MAX_CRITERIA_PER_TASK,
  type Priority,
  type TaskTemplate,
  TEMPLATE_STEPS_MAX,
} from '@awm/shared';
import { useState } from 'react';
import { useCreateTemplate, useDeleteTemplate, useLabels, useUpdateTemplate } from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { NamedEntityForm } from '@/components/common/NamedEntityForm';
import { NameField } from '@/components/common/NameField';
import { TemplateParamRows } from '@/components/settings/TemplateParamRows';
import { stepRowsOf, stepSpecs, TemplateStepRows } from '@/components/settings/TemplateStepRows';
import { TemplateTaskFields } from '@/components/settings/TemplateTaskFields';
import { TemplateVerificationRows } from '@/components/settings/TemplateVerificationRows';
import { Input } from '@/components/ui/Input';
import { MultiSelect } from '@/components/ui/MultiSelect';
import { splitLines } from '@/lib/format';
import { paramRowsError, paramRowsOf, paramSpecs, verificationSpecs } from '@/lib/tasks/templateParams';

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
  const [steps, setSteps] = useState(() => stepRowsOf(template));
  const [labels, setLabels] = useState<string[]>(template?.labels ?? []);
  const [taskDescription, setTaskDescription] = useState(template?.taskDescription ?? '');
  const [criteria, setCriteria] = useState((template?.criteria ?? []).join('\n'));
  const [priority, setPriority] = useState<Priority | null>(template?.priority ?? null);
  const [estimate, setEstimate] = useState<Estimate | null>(template?.estimate ?? null);
  const [paramRows, setParamRows] = useState(() => paramRowsOf(template));
  const [verification, setVerification] = useState<string[]>(template?.verification ?? []);
  const paramsError = paramRowsError(paramRows);
  const specs = stepSpecs(steps);
  const criteriaLines = splitLines(criteria);
  const error = create.error ?? update.error ?? remove.error;
  const tooMany = steps.length > TEMPLATE_STEPS_MAX;
  const tooManyCriteria = criteriaLines.length > MAX_CRITERIA_PER_TASK;
  const labelOptions = projectLabels.map((l) => ({ value: l.name, label: l.name }));

  const submit = () => {
    const n = name.trim();
    const d = description.trim();
    const td = taskDescription.trim();
    if (template) {
      update.mutate(
        {
          id: template.id,
          projectId,
          patch: {
            name: n,
            description: d || null,
            subtasks: specs,
            labels,
            taskDescription: td || null,
            criteria: criteriaLines,
            priority,
            estimate,
            params: paramSpecs(paramRows),
            verification: verificationSpecs(verification),
          },
        },
        { onSuccess: onDone },
      );
    } else {
      create.mutate(
        {
          name: n,
          ...(d ? { description: d } : {}),
          subtasks: specs,
          ...(labels.length ? { labels } : {}),
          ...(td ? { taskDescription: td } : {}),
          ...(criteriaLines.length ? { criteria: criteriaLines } : {}),
          ...(priority ? { priority } : {}),
          ...(estimate !== null ? { estimate } : {}),
          ...(paramSpecs(paramRows).length ? { params: paramSpecs(paramRows) } : {}),
          ...(verificationSpecs(verification).length ? { verification: verificationSpecs(verification) } : {}),
        },
        { onSuccess: onDone },
      );
    }
  };

  return (
    <NamedEntityForm
      onSubmit={submit}
      submitLabel={template ? 'Save' : 'Create template'}
      canSubmit={name.trim() !== '' && specs.length > 0 && !tooMany && !tooManyCriteria && !paramsError}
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
        label={`Steps (max ${TEMPLATE_STEPS_MAX})`}
        error={tooMany ? `At most ${TEMPLATE_STEPS_MAX} steps.` : undefined}
      >
        <TemplateStepRows
          id="tpl-steps"
          rows={steps}
          onChange={setSteps}
          invalid={tooMany}
          describedBy={tooMany ? 'tpl-steps-error' : undefined}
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
      <FormField
        id="tpl-params"
        label="Parameters (optional)"
        hint="Use {{name}} in steps, description and criteria. Asked for when a task is created from this template."
        error={paramsError ?? undefined}
      >
        <TemplateParamRows id="tpl-params" rows={paramRows} onChange={setParamRows} />
      </FormField>
      <FormField
        id="tpl-verification"
        label="Verification checklist (optional)"
        hint="Added as 'Verify: ...' subtasks after the steps."
      >
        <TemplateVerificationRows id="tpl-verification" items={verification} onChange={setVerification} />
      </FormField>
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
