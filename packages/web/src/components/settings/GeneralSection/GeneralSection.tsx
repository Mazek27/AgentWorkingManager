import { useState } from 'react';
import type { ChangeEvent, FormEvent, ReactNode } from 'react';
import type { Project } from '@awm/shared';
import { useUpdateProject } from '@/api/queries';
import { fieldErrorsOf, generalDraftOf, generalPatch, generalProblem, type GeneralDraft } from '@/lib/settings';
import { btn, btnPrimary, input, inputMono } from '@/lib/ui';
import { SettingsSection } from '@/components/common/SectionCard';

const fieldLabel = 'text-xs font-semibold text-fg-body';
const errorText = 'text-xs text-red-text';

function Field({ id, label, error, hint, children }: { id: string; label: string; error?: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className={fieldLabel}>
        {label}
      </label>
      {children}
      {hint && !error && <span className="text-xs text-muted">{hint}</span>}
      {error && (
        <span id={`${id}-error`} role="alert" className={errorText}>
          {error}
        </span>
      )}
    </div>
  );
}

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
    <SettingsSection id="general" title="General">
      <form onSubmit={submit} className="flex flex-col gap-3.5" aria-label="General settings">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(280px,100%),1fr))] gap-3.5">
          <Field id="g-name" label="Name" error={errors.name ?? (dirty && problem ? problem : undefined)}>
            <input id="g-name" className={input} value={draft.name} maxLength={200} required onChange={set('name')} aria-invalid={!!errors.name || undefined} />
          </Field>
          <Field id="g-root" label="Root path" error={errors.rootPath}>
            <input
              id="g-root"
              className={inputMono}
              value={draft.rootPath}
              maxLength={1000}
              placeholder="/path/to/the/checkout"
              onChange={set('rootPath')}
              aria-invalid={!!errors.rootPath || undefined}
            />
          </Field>
        </div>
        <Field id="g-repo" label="Repository URL" hint="Used to link files and commits on tasks." error={errors.repoUrl}>
          <input
            id="g-repo"
            type="url"
            className={inputMono}
            value={draft.repoUrl}
            maxLength={500}
            placeholder="https://github.com/owner/repo"
            onChange={set('repoUrl')}
            aria-invalid={!!errors.repoUrl || undefined}
          />
        </Field>
        <Field id="g-desc" label="Description (Markdown)" error={errors.description}>
          <textarea
            id="g-desc"
            className={`${input} resize-y`}
            rows={draft.description.split('\n').length > 2 ? Math.min(8, draft.description.split('\n').length) : 2}
            value={draft.description}
            maxLength={5000}
            placeholder="What this project is about."
            onChange={set('description')}
            aria-invalid={!!errors.description || undefined}
          />
        </Field>
        {errors.form && (
          <p role="alert" className="text-sm text-red-text">
            {errors.form}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" className={btnPrimary} disabled={!dirty || !!problem || update.isPending}>
            {update.isPending ? 'Saving...' : 'Save changes'}
          </button>
          {dirty && !update.isPending && (
            <button type="button" className={btn} onClick={discard}>
              Discard
            </button>
          )}
          {saved && !dirty && (
            <span role="status" className="text-[13px] text-muted">
              Saved.
            </span>
          )}
        </div>
      </form>
    </SettingsSection>
  );
}
