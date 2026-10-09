import { useState, type FormEvent } from 'react';
import { DECISION_TEXT_MAX, DECISION_TITLE_MAX, decisionLabel, type Decision } from '@awm/shared';
import { useCreateDecision, useUpdateDecision } from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Textarea';

/** What the form does: record a new decision, edit one's texts, or record one that replaces an accepted decision. */
export type DecisionFormTarget =
  | { mode: 'new'; taskId?: string }
  | { mode: 'edit'; decision: Decision }
  | { mode: 'supersede'; decision: Decision };

type NewStatus = 'proposed' | 'accepted';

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
 * `supersedesId` is the accepted one, which becomes superseded once the new one is accepted. Editing changes only
 * the texts (any status). Server errors (400 / 404 / 409) show inline.
 */
export function DecisionForm({ projectId, target, onDone }: { projectId: string; target: DecisionFormTarget; onDone: () => void }) {
  const create = useCreateDecision(projectId);
  const update = useUpdateDecision();
  const editing = target.mode === 'edit' ? target.decision : null;
  const [title, setTitle] = useState(editing?.title ?? '');
  const [context, setContext] = useState(editing?.context ?? '');
  const [decision, setDecision] = useState(editing?.decision ?? '');
  const [consequences, setConsequences] = useState(editing?.consequences ?? '');
  const [status, setStatus] = useState<NewStatus>('accepted');
  const pending = create.isPending || update.isPending;
  const canSubmit = title.trim() !== '' && decision.trim() !== '' && !pending;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    const texts = { title: title.trim(), decision: decision.trim() };
    if (editing) {
      update.mutate(
        { id: editing.id, projectId, patch: { ...texts, context: context.trim() || null, consequences: consequences.trim() || null } },
        { onSuccess: onDone },
      );
      return;
    }
    create.mutate(
      {
        ...texts,
        ...(context.trim() ? { context: context.trim() } : {}),
        ...(consequences.trim() ? { consequences: consequences.trim() } : {}),
        ...(target.mode === 'supersede' ? { supersedesId: target.decision.id } : {}),
        ...(target.mode === 'new' && target.taskId ? { taskId: target.taskId } : {}),
        status,
      },
      { onSuccess: onDone },
    );
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      {target.mode === 'supersede' && (
        <p className="text-[13px] text-muted">
          Replaces {decisionLabel(target.decision.number)} "{target.decision.title}". It becomes superseded once this decision is accepted.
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
      <FormField id="adr-context" label="Context (optional)" hint="Why a decision is needed: the problem and constraints. Markdown.">
        <Textarea id="adr-context" rows={3} value={context} onChange={(e) => setContext(e.target.value)} maxLength={DECISION_TEXT_MAX} />
      </FormField>
      <FormField id="adr-decision" label="Decision" hint="What is decided. Once accepted, agents see the title and the start of this text at registration. Markdown.">
        <Textarea id="adr-decision" rows={4} value={decision} onChange={(e) => setDecision(e.target.value)} maxLength={DECISION_TEXT_MAX} required />
      </FormField>
      <FormField id="adr-consequences" label="Consequences (optional)" hint="Trade-offs and follow-ups. Markdown.">
        <Textarea id="adr-consequences" rows={3} value={consequences} onChange={(e) => setConsequences(e.target.value)} maxLength={DECISION_TEXT_MAX} />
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
          {pending ? 'Saving...' : editing ? 'Save' : target.mode === 'supersede' ? 'Record replacement' : 'Record decision'}
        </Button>
      </div>
    </form>
  );
}
