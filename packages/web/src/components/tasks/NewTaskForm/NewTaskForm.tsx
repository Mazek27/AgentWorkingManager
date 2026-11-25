import { DEFAULT_PRIORITY, type Estimate, type FieldValue, type Priority } from '@awm/shared';
import type { FormEvent } from 'react';
import { useMemo, useState } from 'react';
import { apiFetch, jsonBody } from '@/api/client';
import {
  useAppTypes,
  useCreateTask,
  useFields,
  useLabels,
  useMilestones,
  useTaskIndex,
  useTemplates,
} from '@/api/queries';
import { useSimilarTasks } from '@/api/queries/search';
import { AppTypeSelect } from '@/components/appTypes/AppTypeSelect';
import { FormField } from '@/components/common/FormField';
import { MutationError } from '@/components/common/MutationError';
import { FieldValueEditor } from '@/components/fields/FieldValueEditor';
import { DueDateInput } from '@/components/tasks/DueDateInput';
import { EstimateSelect } from '@/components/tasks/EstimateSelect';
import { PrioritySelect } from '@/components/tasks/PrioritySelect';
import { type PendingRelation, SmartRecommendation } from '@/components/tasks/SmartRecommendation';
import { TemplateParamFields } from '@/components/tasks/TemplateParamFields';
import { TemplatePreview } from '@/components/tasks/TemplatePreview';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { MultiSelect } from '@/components/ui/MultiSelect';
import { Select } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Textarea';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { isEmptyValue, liveFields, missingRequired } from '@/lib/fields/fields';
import { countLabel, splitLines } from '@/lib/format';
import {
  applyPrefill,
  type Prefill,
  RECOMMEND_DEBOUNCE_MS,
  recommend,
  shouldRecommend,
} from '@/lib/recommend/recommend';
import { labelOptions } from '@/lib/tasks/labels';
import { initialParamValues, missingParams, paramPayload } from '@/lib/tasks/templateParams';
import { templatePrefill } from '@/lib/tasks/templatePrefill';

/**
 * The "New task" form (title, description, priority, due date, template, milestone, labels, subtasks, blocked by); shown in the
 * project layout's dialog. "Labels" (when the project has any) and "Blocked by" are `MultiSelect`s (Q-1); a template's
 * labels are added by the server.
 */
export function NewTaskForm({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const create = useCreateTask(projectId);
  const tasks = useTaskIndex(projectId, false);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState<Priority>(DEFAULT_PRIORITY);
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [dueDate, setDueDate] = useState<string | null>(null);
  const [subtasks, setSubtasks] = useState('');
  const [blockedBy, setBlockedBy] = useState<string[]>([]);
  const templates = useTemplates(projectId);
  const [templateName, setTemplateName] = useState('');
  const milestones = useMilestones(projectId);
  const [milestoneId, setMilestoneId] = useState('');
  const appTypes = useAppTypes(projectId);
  const [appTypeId, setAppTypeId] = useState('');
  const labels = useLabels(projectId);
  const [labelIds, setLabelIds] = useState<string[]>([]);
  const fields = useFields(projectId);
  const [fieldValues, setFieldValues] = useState<Record<string, FieldValue | null>>({});
  const [moreFields, setMoreFields] = useState(false);
  const live = liveFields(fields.data ?? []);
  const requiredFields = live.filter((f) => f.required);
  const optionalFields = live.filter((f) => !f.required);
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const missing = missingRequired(live, fieldValues);
  const template = (templates.data ?? []).find((t) => t.name === templateName) ?? null;
  const selectTemplate = (name: string) => {
    const next = (templates.data ?? []).find((t) => t.name === name) ?? null;
    const filled = templatePrefill(template, next, { description, priority, estimate });
    setDescription(filled.description);
    setPriority(filled.priority);
    setEstimate(filled.estimate);
    setTemplateName(name);
    setParamValues(initialParamValues(next?.params ?? []));
  };
  const templateParams = template?.params ?? [];
  const missingTplParams = missingParams(templateParams, paramValues);
  const templateParamsPayload = paramPayload(templateParams, paramValues);
  const [relation, setRelation] = useState<PendingRelation | null>(null);
  const [prefillUndo, setPrefillUndo] = useState<Prefill | null>(null);
  const debouncedTitle = useDebouncedValue(title, RECOMMEND_DEBOUNCE_MS);
  const similar = useSimilarTasks(projectId, shouldRecommend(debouncedTitle) ? debouncedTitle.trim() : null);
  const recommendations = useMemo(
    () => (similar.data ? recommend(similar.data.results, projectId, tasks.data?.tasks ?? []) : null),
    [similar.data, projectId, tasks.data],
  );
  const openTasks = (tasks.data?.tasks ?? []).filter((t) => t.status !== 'done');

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const t = title.trim();
    if (!t || missing.length > 0 || missingTplParams.length > 0) return;
    const lines = splitLines(subtasks);
    const setValues = Object.entries(fieldValues).filter(([, v]) => !isEmptyValue(v));
    create.mutate(
      {
        title: t,
        ...(description.trim() ? { description: description.trim() } : {}),
        priority,
        ...(estimate !== null ? { estimate } : {}),
        ...(dueDate ? { dueDate } : {}),
        ...(lines.length > 0 ? { subtasks: lines } : {}),
        ...(blockedBy.length > 0 ? { blockedBy } : {}),
        ...(template ? { template: template.name } : {}),
        ...(templateParamsPayload ? { templateParams: templateParamsPayload } : {}),
        ...(milestoneId ? { milestoneId } : {}),
        ...(appTypeId ? { appTypeId } : {}),
        ...(labelIds.length > 0 ? { labelIds } : {}),
        ...(setValues.length > 0 ? { fieldValues: Object.fromEntries(setValues) } : {}),
      },
      {
        onSuccess: (created) => {
          // Best effort: the relation never blocks or fails the creation.
          if (!relation) return onDone();
          apiFetch(`/api/tasks/${encodeURIComponent(created.id)}/relations`, {
            method: 'POST',
            ...jsonBody({ kind: relation.kind, targets: [relation.taskId] }),
          })
            .catch(() => undefined)
            .finally(onDone);
        },
      },
    );
  };

  const fieldRow = (f: (typeof live)[number]) => (
    <FormField
      key={f.id}
      id={`t-field-${f.id}`}
      label={
        <>
          {f.name}
          {f.required ? (
            <span aria-label="required" className="ml-0.5 text-red-text">
              *
            </span>
          ) : (
            ' (optional)'
          )}
        </>
      }
    >
      <FieldValueEditor
        id={`t-field-${f.id}`}
        field={f}
        value={fieldValues[f.id]}
        className="justify-start"
        onChange={(v) => setFieldValues((prev) => ({ ...prev, [f.id]: v }))}
      />
    </FormField>
  );

  return (
    <form onSubmit={submit} className="space-y-3">
      <FormField id="t-title" label="Title">
        <Input
          id="t-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          autoFocus
          required
          maxLength={300}
        />
      </FormField>
      <SmartRecommendation
        recommendations={recommendations}
        relation={relation}
        onRelation={setRelation}
        prefilled={prefillUndo !== null}
        onPrefill={(rec) => {
          const { next, prev } = applyPrefill(rec, { milestoneId, labelIds });
          setPrefillUndo(prev);
          setMilestoneId(next.milestoneId);
          setLabelIds(next.labelIds);
        }}
        onUndoPrefill={() => {
          if (prefillUndo) {
            setMilestoneId(prefillUndo.milestoneId);
            setLabelIds(prefillUndo.labelIds);
          }
          setPrefillUndo(null);
        }}
      />
      {templates.data && templates.data.length > 0 && (
        <FormField id="t-template" label="Template">
          <Select
            id="t-template"
            value={templateName}
            onValueChange={selectTemplate}
            options={[
              { value: '', label: 'None' },
              ...templates.data.map((t) => ({
                value: t.name,
                label: `${t.name} (${countLabel(t.subtasks.length, 'step')})`,
              })),
            ]}
          />
        </FormField>
      )}
      {template && <TemplatePreview template={template} />}
      {templateParams.length > 0 && (
        <TemplateParamFields params={templateParams} values={paramValues} onChange={setParamValues} />
      )}
      <FormField id="t-desc" label="Description">
        <Textarea id="t-desc" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
      </FormField>
      <FormField id="t-priority" label="Priority">
        <PrioritySelect id="t-priority" value={priority} onValueChange={setPriority} />
      </FormField>
      <FormField id="t-estimate" label="Estimate (optional)">
        <EstimateSelect id="t-estimate" value={estimate} onValueChange={setEstimate} />
      </FormField>
      <FormField id="t-due" label="Due date (optional)">
        <DueDateInput id="t-due" value={dueDate} onValueChange={setDueDate} />
      </FormField>
      {milestones.data && milestones.data.length > 0 && (
        <FormField id="t-milestone" label="Milestone">
          <Select
            id="t-milestone"
            value={milestoneId}
            onValueChange={setMilestoneId}
            options={[{ value: '', label: 'None' }, ...milestones.data.map((m) => ({ value: m.id, label: m.name }))]}
          />
        </FormField>
      )}
      {appTypes.data && appTypes.data.length > 0 && (
        <FormField id="t-app-type" label="App type (optional)">
          <AppTypeSelect id="t-app-type" projectId={projectId} value={appTypeId} onValueChange={setAppTypeId} />
        </FormField>
      )}
      {labels.data && labels.data.length > 0 && (
        <FormField id="t-labels" label="Labels (optional)">
          <MultiSelect
            id="t-labels"
            aria-label="Labels"
            options={labelOptions(labels.data)}
            value={labelIds}
            onValueChange={setLabelIds}
            noun="label"
            placeholder="None"
          />
        </FormField>
      )}
      {requiredFields.map((f) => fieldRow(f))}
      {optionalFields.length > 0 && (
        <div className="space-y-3">
          <Button
            variant="link"
            aria-expanded={moreFields}
            aria-controls="t-more-fields"
            onClick={() => setMoreFields((v) => !v)}
          >
            {moreFields ? 'Fewer fields' : `More fields (${optionalFields.length})`}
          </Button>
          {moreFields && (
            <div id="t-more-fields" className="space-y-3">
              {optionalFields.map((f) => fieldRow(f))}
            </div>
          )}
        </div>
      )}
      <FormField id="t-sub" label="Subtasks (one per line)">
        <Textarea id="t-sub" rows={4} value={subtasks} onChange={(e) => setSubtasks(e.target.value)} />
      </FormField>
      {openTasks.length > 0 && (
        <FormField id="t-deps" label="Blocked by (optional)">
          <MultiSelect
            id="t-deps"
            options={openTasks.map((t) => ({ value: t.id, label: t.title }))}
            value={blockedBy}
            onValueChange={setBlockedBy}
            noun="task"
            placeholder="None"
          />
        </FormField>
      )}
      {missingTplParams.length > 0 && (
        <p className="text-xs text-muted" data-testid="required-params-hint">
          Required parameters: {missingTplParams.map((p) => p.name).join(', ')}
        </p>
      )}
      {missing.length > 0 && (
        <p className="text-xs text-muted" data-testid="required-fields-hint">
          Required: {missing.map((f) => f.name).join(', ')}
        </p>
      )}
      <MutationError error={create.error} />
      <div className="flex justify-end gap-2">
        <Button onClick={onDone}>Cancel</Button>
        <Button
          type="submit"
          variant="primary"
          disabled={create.isPending || !title.trim() || missing.length > 0 || missingTplParams.length > 0}
        >
          {create.isPending ? 'Creating...' : 'Create task'}
        </Button>
      </div>
    </form>
  );
}
