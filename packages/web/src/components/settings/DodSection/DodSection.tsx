import { DOD_ITEM_TEXT_MAX, type DodPhase, MAX_DOD_ITEMS, type Project } from '@awm/shared';
import type { FormEvent } from 'react';
import { useState } from 'react';
import { useUpdateProject } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { Button } from '@/components/ui/Button';
import { Select, type SelectOption } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Textarea';
import { editorKeyDown } from '@/lib/browser/editorKeys';
import { splitLines } from '@/lib/format';
import { dodProblem } from './dodProblem';

const PHASE_OPTIONS: SelectOption<DodPhase>[] = [
  { value: 'before-merge', label: 'Before merge' },
  { value: 'after-merge', label: 'After merge' },
];

/**
 * The project's Definition of Done as the "Definition of Done" section of the Settings tab: the numbered
 * checklist with an "Edit list" editor (one item per line). Agents confirm items when they mark a task done;
 * unchanged lines keep their ids and phases. The phase of an item is picked next to it and saved at once.
 */
export function DodSection({ project }: { project: Project }) {
  const update = useUpdateProject();
  const items = project.definitionOfDone;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  const parsed = splitLines(draft);
  const problem = editing ? dodProblem(parsed) : null;

  const startEdit = () => {
    setDraft(items.map((i) => i.text).join('\n'));
    update.reset();
    setEditing(true);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (problem) return;
    update.mutate({ id: project.id, patch: { definitionOfDone: parsed } }, { onSuccess: () => setEditing(false) });
  };

  // The other items go as plain texts, which keep their stored phase.
  const setPhase = (id: string, phase: DodPhase) =>
    update.mutate({
      id: project.id,
      patch: { definitionOfDone: items.map((i) => (i.id === id ? { text: i.text, phase } : i.text)) },
    });

  return (
    <SectionCard
      id="dod"
      title="Definition of Done"
      action={!editing && <Button onClick={startEdit}>{items.length > 0 ? 'Edit list' : 'Set up'}</Button>}
      intro="Agents confirm each item when they mark a task done. Items marked After merge can only be checked once the PR is merged."
    >
      {editing ? (
        <form onSubmit={submit} className="flex flex-col gap-2">
          <label htmlFor="dod-editor" className="text-xs text-muted">
            One item per line (max {MAX_DOD_ITEMS}, {DOD_ITEM_TEXT_MAX} chars each).
          </label>
          <Textarea
            id="dod-editor"
            rows={Math.min(12, Math.max(4, parsed.length + 1))}
            value={draft}
            autoFocus
            placeholder={'e.g. Tests pass\nDocs updated'}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={editorKeyDown({ onCancel: () => setEditing(false) })}
          />
          <MutationError error={problem} />
          <MutationError error={update.error} />
          <div className="flex gap-2">
            <Button type="submit" variant="primary" disabled={update.isPending || !!problem}>
              {update.isPending ? 'Saving...' : 'Save'}
            </Button>
            <Button onClick={() => setEditing(false)}>Cancel</Button>
          </div>
        </form>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted">
          No Definition of Done yet. Add completion criteria (e.g. "Tests pass") that agents confirm when they finish a
          task.
        </p>
      ) : (
        <>
          <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-sm">
            {items.map((i) => (
              <li key={i.id}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 break-words">{i.text}</span>
                  <Select
                    aria-label={`When to check: ${i.text}`}
                    size="sm"
                    value={i.phase ?? 'before-merge'}
                    options={PHASE_OPTIONS}
                    onValueChange={(phase) => setPhase(i.id, phase)}
                  />
                </div>
              </li>
            ))}
          </ol>
          <MutationError error={update.error} />
        </>
      )}
    </SectionCard>
  );
}
