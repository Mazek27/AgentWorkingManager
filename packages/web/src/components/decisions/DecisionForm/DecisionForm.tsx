import { DECISION_TEXT_MAX, DECISION_TITLE_MAX, type Decision, decisionLabel } from '@awm/shared';
import { type FormEvent, useState } from 'react';
import { useCreateDecision, useTaskIndex, useUpdateDecision } from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Textarea';

/** What the form does: record a new decision, edit one's texts, or record one that replaces an accepted decision. */
export type DecisionFormTarget =
  | { mode: 'new' }
  | { mode: 'edit'; decision: Decision }
  | { mode: 'supersede'; decision: Decision };

type NewStatus = 'proposed' | 'accepted';

/** The task picker's value for "no task" (`''` is mapped by the Select wrapper). */
const NO_TASK = '';

const STATUS_OPTIONS = [
  { value: 'accepted' as const, label: 'Accepted (decided now)' },
  { value: 'proposed' as const, label: 'Proposed (decide later)' },
];

/** Dialog title of a target. */
export function decisionFormTitle(target: DecisionFormTarget): string {
  if (target.mode === 'edit') return `Edit ${decisionLabel(target.decision.number)}`;
  if (target.mode === 'supersede') return `Supersede ${decisionLabel(target.decision.number)}`;
  return 'New decision';
}

/**
 * Create / edit / supersede form of a decision (ADR): title, context, decision and consequences (Markdown). A new
 * decision is recorded `accepted` (the human decides) or `proposed`; superseding creates a decision whose
 * `supersedesId` is the accepted one, which becomes superseded once the new one is accepted. Editing changes the
 * texts and the task (never offered for an accepted decision: it is locked, supersede it instead). The optional task
 * picker links the task the decision came from. Server errors (400 / 404 / 409) show inline.
 */
export function DecisionForm({
  projectId,
  target,
  onDone,
}: {
  projectId: string;
  target: DecisionFormTarget;
  onDone: () => void;
}) {
  const create = useCreateDecision(projectId);
  const update = useUpdateDecision();
  const editing = target.mode === 'edit' ? target.decision : null;
  const [title, setTitle] = useState(editing?.title ?? '');
  const [context, setContext] = useState(editing?.context ?? '');
  const [decision, setDecision] = useState(editing?.decision ?? '');
  const [consequences, setConsequences] = useState(editing?.consequences ?? '');
  const [status, setStatus] = useState<NewStatus>('accepted');
  const tasks = useTaskIndex(projectId, false);
  const [taskId, setTaskId] = useState(editing?.taskId ?? NO_TASK);
  const taskOptions = [
    { value: NO_TASK, label: 'No task' },
    ...(tasks.data?.tasks ?? []).map((t) => ({ value: t.id, label: t.title })),
    // A linked task that is not in the list (yet): keep it selectable instead of silently clearing it.
    ...(editing?.taskId && !(tasks.data?.tasks ?? []).some((t) => t.id === editing.taskId)
      ? [{ value: editing.taskId, label: editing.taskTitle ?? 'Linked task' }]
      : []),
  ];
  const pending = create.isPending || update.isPending;
  const canSubmit = title.trim() !== '' && decision.trim() !== '' && !pending;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    const texts = { title: title.trim(), decision: decision.trim() };
    if (editing) {
      update.mutate(
        {
          id: editing.id,
          projectId,
          patch: {
            ...texts,
            context: context.trim() || null,
            consequences: consequences.trim() || null,
            ...(taskId !== (editing.taskId ?? NO_TASK) ? { taskId: taskId || null } : {}),
          },
        },
        { onSuccess: onDone },
      );
      return;
    }
    create.mutate(
      {
        ...texts,
        ...(context.trim() ? { context: context.trim() } : {}),
        ...(consequences.trim() ? { consequences: consequences.trim() } : {}),
        ...(taskId ? { taskId } : {}),
        ...(target.mode === 'supersede' ? { supersedesId: target.decision.id } : {}),
        status,
      },
      { onSuccess: onDone },
    );
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      {target.mode === 'supersede' && (
        <p className="text-[13px] text-muted">
          Replaces {decisionLabel(target.decision.number)} "{target.decision.title}". It becomes superseded once this
          decision is accepted.
        </p>
      )}
      <FormField id="adr-title" label="Title">
        <Input
          id="adr-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={DECISION_TITLE_MAX}
          required
          autoFocus
          placeholder="Use SQLite in WAL mode"
        />
      </FormField>
      <FormField
        id="adr-context"
        label="Context (optional)"
        hint="Why a decision is needed: the problem and constraints. Markdown."
      >
        <Textarea
          id="adr-context"
          rows={3}
          value={context}
          onChange={(e) => setContext(e.target.value)}
          maxLength={DECISION_TEXT_MAX}
        />
      </FormField>
      <FormField
        id="adr-decision"
        label="Decision"
        hint="What is decided. Once accepted, agents see the title and the start of this text at registration. Markdown."
      >
        <Textarea
          id="adr-decision"
          rows={4}
          value={decision}
          onChange={(e) => setDecision(e.target.value)}
          maxLength={DECISION_TEXT_MAX}
          required
        />
      </FormField>
      <FormField id="adr-consequences" label="Consequences (optional)" hint="Trade-offs and follow-ups. Markdown.">
        <Textarea
          id="adr-consequences"
          rows={3}
          value={consequences}
          onChange={(e) => setConsequences(e.target.value)}
          maxLength={DECISION_TEXT_MAX}
        />
      </FormField>
      <FormField
        id="adr-task"
        label="Task (optional)"
        hint="The task this decision came from; it shows on the task's page."
      >
        <Select
          id="adr-task"
          aria-label="Task"
          value={taskId}
          onValueChange={setTaskId}
          options={taskOptions}
          fit="content"
        />
      </FormField>
      {!editing && (
        <FormField id="adr-status" label="Status">
          <Select id="adr-status" value={status} onValueChange={setStatus} options={STATUS_OPTIONS} />
        </FormField>
      )}
      <MutationError error={create.error ?? update.error} />
      <div className="flex justify-end gap-2">
        <Button onClick={onDone}>Back</Button>
        <Button type="submit" variant="primary" disabled={!canSubmit}>
          {pending
            ? 'Saving...'
            : editing
              ? 'Save'
              : target.mode === 'supersede'
                ? 'Record replacement'
                : 'Record decision'}
        </Button>
      </div>
    </form>
  );
}
