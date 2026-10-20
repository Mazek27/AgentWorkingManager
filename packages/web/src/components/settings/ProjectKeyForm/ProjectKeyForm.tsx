import { PROJECT_KEY_RE, type Project } from '@awm/shared';
import type { FormEvent } from 'react';
import { useState } from 'react';
import { useUpdateProject } from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';

const KEY_HINT =
  'The prefix of every task key (AWM-12). Changing it changes every task key; branches and commits using the old key stop matching.';

/** The problem with a typed key (already trimmed and upper-cased), or null when it is valid or empty. */
export function projectKeyProblem(key: string): string | null {
  if (key === '' || PROJECT_KEY_RE.test(key)) return null;
  return 'Use 2-10 letters or digits, starting with a letter.';
}

/**
 * The project key (`AWM`) -> `PATCH /api/projects/:id` with `{ key }`. Upper-cases while typing; Save is disabled while
 * the key is unchanged, empty or invalid. A 409 (key taken) / 400 shows under the field. `project.key` is null on an
 * older server: the field starts empty and can still be saved. `embedded` renders it as a hairline-separated block inside
 * another section card (General) instead of a card of its own.
 */
export function ProjectKeyForm({ project, embedded = false }: { project: Project; embedded?: boolean }) {
  const update = useUpdateProject();
  const current = project.key ?? '';
  const [draft, setDraft] = useState(current);
  const [saved, setSaved] = useState(false);
  const problem = projectKeyProblem(draft);
  const dirty = draft !== current;
  const canSave = dirty && draft !== '' && !problem && !update.isPending;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    update.mutate(
      { id: project.id, patch: { key: draft } },
      {
        onSuccess: (p) => {
          setDraft(p.key ?? draft);
          setSaved(true);
        },
      },
    );
  };

  const form = (
    <form onSubmit={submit} className="flex flex-col gap-3.5" aria-label="Project key">
      <FormField
        id="g-key"
        label="Key"
        labelVariant="strong"
        hint={project.key ? KEY_HINT : `This server has not assigned a key yet. ${KEY_HINT}`}
        error={dirty && problem ? problem : undefined}
      >
        <Input
          id="g-key"
          mono
          className="w-40"
          value={draft}
          maxLength={10}
          placeholder="AWM"
          autoCapitalize="characters"
          onChange={(e) => {
            setSaved(false);
            update.reset();
            setDraft(e.target.value.toUpperCase().trim());
          }}
          aria-invalid={(dirty && !!problem) || !!update.error || undefined}
        />
      </FormField>
      <MutationError error={update.error} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" disabled={!canSave}>
          {update.isPending ? 'Saving...' : 'Save key'}
        </Button>
        {saved && !dirty && (
          <span role="status" className="text-[13px] text-muted">
            Saved.
          </span>
        )}
      </div>
    </form>
  );

  if (embedded) {
    return (
      <div id="project-key" className="flex flex-col gap-3 border-t border-divider pt-4">
        <h3 className="text-[15px] font-semibold">Project key</h3>
        {form}
      </div>
    );
  }
  return (
    <SectionCard id="project-key" title="Project key">
      {form}
    </SectionCard>
  );
}
