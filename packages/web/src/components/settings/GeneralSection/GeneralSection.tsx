import type { Project } from '@awm/shared';
import { WIP_LIMIT_MAX } from '@awm/shared';
import type { ChangeEvent, FormEvent } from 'react';
import { useState } from 'react';
import { useUpdateProject } from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { ProjectBudgetForm } from '@/components/settings/ProjectBudgetForm';
import { ProjectKeyForm } from '@/components/settings/ProjectKeyForm';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/Textarea';
import {
  fieldErrorsOf,
  type GeneralDraft,
  generalDraftOf,
  generalPatch,
  generalProblem,
  wipLimitProblem,
} from '@/lib/projects/settings';

/** 2 rows, growing with the text up to 8. */
const descriptionRows = (text: string) => {
  const lines = text.split('\n').length;
  return lines > 2 ? Math.min(8, lines) : 2;
};

/**
 * General settings: name, root path, other root paths (CONTRACT "Root paths"), repository URL, description and the WIP limit per agent (0 = off; CONTRACT
 * "Priority and WIP limit") -> `PATCH /api/projects/:id` with only the changed fields (CONTRACT "Projects"). Save stays disabled while the form matches the project; a 400 shows its
 * zod issues under the fields (e.g. a repository URL with another scheme).
 */
export function GeneralSection({ project }: { project: Project }) {
  const update = useUpdateProject();
  const [draft, setDraft] = useState<GeneralDraft>(() => generalDraftOf(project));
  const [saved, setSaved] = useState(false);
  const patch = generalPatch(project, draft);
  const nameProblem = generalProblem(draft);
  const wipProblem = wipLimitProblem(draft);
  const problem = nameProblem ?? wipProblem;
  const errors = fieldErrorsOf(update.error);
  // A WIP limit typed out of range is a change too: Save stays disabled with the message under the field.
  const dirty = patch !== null || draft.wipLimit.trim() !== String(project.wipLimit);
  const nameError = errors.name ?? (dirty && nameProblem ? nameProblem : undefined);
  const wipError = errors.wipLimit ?? wipProblem ?? undefined;

  const set = (key: keyof GeneralDraft) => (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    setSaved(false);
    setDraft((d) => ({ ...d, [key]: e.target.value }));
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!patch || problem) return;
    update.mutate(
      { id: project.id, patch },
      {
        onSuccess: (p) => {
          setDraft(generalDraftOf(p));
          setSaved(true);
        },
      },
    );
  };

  const discard = () => {
    update.reset();
    setSaved(false);
    setDraft(generalDraftOf(project));
  };

  return (
    <SectionCard id="general" title="General">
      <form onSubmit={submit} className="flex flex-col gap-3.5" aria-label="General settings">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(280px,100%),1fr))] gap-3.5">
          <FormField id="g-name" label="Name" labelVariant="strong" error={nameError}>
            <Input
              id="g-name"
              value={draft.name}
              maxLength={200}
              required
              onChange={set('name')}
              aria-invalid={!!errors.name || undefined}
            />
          </FormField>
          <FormField id="g-root" label="Root path" labelVariant="strong" error={errors.rootPath}>
            <Input
              id="g-root"
              mono
              value={draft.rootPath}
              maxLength={1000}
              placeholder="/path/to/the/checkout"
              onChange={set('rootPath')}
              aria-invalid={!!errors.rootPath || undefined}
            />
          </FormField>
        </div>
        <FormField
          id="g-roots"
          label="Other root paths"
          labelVariant="strong"
          hint="Checkouts of this project on another OS or machine sharing this board, one per line. Agents add theirs when they register."
          error={errors.rootPaths}
        >
          <Textarea
            id="g-roots"
            mono
            className="resize-y"
            rows={Math.max(2, Math.min(6, draft.rootPaths.split('\n').length))}
            value={draft.rootPaths}
            placeholder={'C:\\Users\\me\\repo\n/home/me/repo'}
            onChange={set('rootPaths')}
            aria-invalid={!!errors.rootPaths || undefined}
          />
        </FormField>
        <FormField
          id="g-repo"
          label="Repository URL"
          labelVariant="strong"
          hint="Used to link commits on tasks (and files, with the Repository editor)."
          error={errors.repoUrl}
        >
          <Input
            id="g-repo"
            type="url"
            mono
            value={draft.repoUrl}
            maxLength={500}
            placeholder="https://github.com/owner/repo"
            onChange={set('repoUrl')}
            aria-invalid={!!errors.repoUrl || undefined}
          />
        </FormField>
        <FormField id="g-desc" label="Description (Markdown)" labelVariant="strong" error={errors.description}>
          <Textarea
            id="g-desc"
            className="resize-y"
            rows={descriptionRows(draft.description)}
            value={draft.description}
            maxLength={5000}
            placeholder="What this project is about."
            onChange={set('description')}
            aria-invalid={!!errors.description || undefined}
          />
        </FormField>
        <FormField
          id="g-wip"
          label="WIP limit per agent"
          labelVariant="strong"
          hint="Max in-progress tasks per agent before claim_task warns it (never blocks); 0 = off."
          error={wipError}
        >
          <Input
            id="g-wip"
            type="number"
            inputMode="numeric"
            className="w-28"
            min={0}
            max={WIP_LIMIT_MAX}
            step={1}
            value={draft.wipLimit}
            onChange={set('wipLimit')}
            aria-invalid={!!wipError || undefined}
          />
        </FormField>
        <MutationError error={errors.form} />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" disabled={!dirty || !!problem || update.isPending}>
            {update.isPending ? 'Saving...' : 'Save changes'}
          </Button>
          {dirty && !update.isPending && <Button onClick={discard}>Discard</Button>}
          {saved && !dirty && (
            <span role="status" className="text-[13px] text-muted">
              Saved.
            </span>
          )}
        </div>
      </form>
      <ProjectBudgetForm key={`budget-${project.id}:${project.budgetUsd ?? ''}`} project={project} />
      <ProjectKeyForm key={`${project.id}:${project.key ?? ''}`} project={project} embedded />
    </SectionCard>
  );
}
