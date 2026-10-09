import { useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import type { Project } from '@awm/shared';
import { useUpdateProject } from '@/api/queries';
import { fieldErrorsOf, generalDraftOf, generalPatch, generalProblem, type GeneralDraft } from '@/lib/settings';
import { FormField } from '@/components/common/FormField';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/Textarea';

/** 2 rows, growing with the text up to 8. */
const descriptionRows = (text: string) => {
  const lines = text.split('\n').length;
  return lines > 2 ? Math.min(8, lines) : 2;
};

/**
 * General settings: name, root path, repository URL and description -> `PATCH /api/projects/:id` with only the
 * changed fields (CONTRACT "Projects"). Save stays disabled while the form matches the project; a 400 shows its
 * zod issues under the fields (e.g. a repository URL with another scheme).
 */
export function GeneralSection({ project }: { project: Project }) {
  const update = useUpdateProject();
  const [draft, setDraft] = useState<GeneralDraft>(() => generalDraftOf(project));
  const [saved, setSaved] = useState(false);
  const patch = generalPatch(project, draft);
  const problem = generalProblem(draft);
  const errors = fieldErrorsOf(update.error);
  const dirty = patch !== null;
  const nameError = errors.name ?? (dirty && problem ? problem : undefined);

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
            <Input id="g-name" value={draft.name} maxLength={200} required onChange={set('name')} aria-invalid={!!errors.name || undefined} />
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
        <FormField id="g-repo" label="Repository URL" labelVariant="strong" hint="Used to link commits on tasks (and files, with the Repository editor)." error={errors.repoUrl}>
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
    </SectionCard>
  );
}
