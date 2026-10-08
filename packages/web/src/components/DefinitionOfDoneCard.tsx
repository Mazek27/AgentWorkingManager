import { useState } from 'react';
import type { FormEvent } from 'react';
import { DOD_ITEM_TEXT_MAX, MAX_DOD_ITEMS, type Project } from '@awm/shared';
import { useUpdateProject } from '../api/queries';
import { splitLines } from '../lib/format';
import { btn, btnPrimary, card, input, mutedText } from '../lib/ui';

/** Client-side check of the edited list (the server validates the same rules and answers 400). */
function problemOf(items: string[]): string | null {
  if (items.length > MAX_DOD_ITEMS) return `At most ${MAX_DOD_ITEMS} items (you have ${items.length}).`;
  const long = items.find((t) => t.length > DOD_ITEM_TEXT_MAX);
  if (long) return `Items can be at most ${DOD_ITEM_TEXT_MAX} characters: "${long.slice(0, 40)}…"`;
  const seen = new Set<string>();
  for (const t of items) {
    const key = t.toLowerCase();
    if (seen.has(key)) return `Duplicate item: "${t}"`;
    seen.add(key);
  }
  return null;
}

/**
 * The project's Definition of Done: a collapsible card with the numbered checklist and an editor (one item per
 * line). Agents confirm items when they mark a task done; unchanged lines keep their ids.
 */
export function DefinitionOfDoneCard({ project }: { project: Project }) {
  const update = useUpdateProject();
  const items = project.definitionOfDone;
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  const parsed = splitLines(draft);
  const problem = editing ? problemOf(parsed) : null;

  const startEdit = () => {
    setDraft(items.map((i) => i.text).join('\n'));
    update.reset();
    setExpanded(true);
    setEditing(true);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (problem) return;
    update.mutate({ id: project.id, patch: { definitionOfDone: parsed } }, { onSuccess: () => setEditing(false) });
  };

  return (
    <section aria-labelledby="dod-heading" className={`${card} mb-4 px-3 py-2`}>
      <div className="flex items-center justify-between gap-3">
        <h2 id="dod-heading" className="text-sm font-semibold">
          <button
            type="button"
            className="inline-flex items-center gap-1.5 hover:underline"
            aria-expanded={expanded}
            aria-controls="dod-body"
            onClick={() => setExpanded((v) => !v)}
          >
            <span aria-hidden="true" className="inline-block w-3 text-slate-400 dark:text-zinc-500">
              {expanded ? '▾' : '▸'}
            </span>
            Definition of done ({items.length})
          </button>
        </h2>
        {!editing && (
          <button type="button" className={btn} onClick={startEdit}>
            {items.length > 0 ? 'Edit' : 'Set up'}
          </button>
        )}
      </div>
      {expanded && (
        <div id="dod-body" className="mt-2">
          {editing ? (
            <form onSubmit={submit} className="space-y-2">
              <label htmlFor="dod-editor" className={`${mutedText} block text-xs`}>
                One item per line (max {MAX_DOD_ITEMS}, {DOD_ITEM_TEXT_MAX} chars each). Agents confirm the items they
                verified when they mark a task done.
              </label>
              <textarea
                id="dod-editor"
                className={input}
                rows={Math.min(12, Math.max(4, parsed.length + 1))}
                value={draft}
                autoFocus
                placeholder={'e.g. Tests pass\nDocs updated'}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setEditing(false);
                }}
              />
              {problem && <p className="text-sm text-red-600 dark:text-red-400">{problem}</p>}
              {update.error && <p className="text-sm text-red-600 dark:text-red-400">{update.error.message}</p>}
              <div className="flex gap-2">
                <button type="submit" className={btnPrimary} disabled={update.isPending || !!problem}>
                  {update.isPending ? 'Saving...' : 'Save'}
                </button>
                <button type="button" className={btn} onClick={() => setEditing(false)}>
                  Cancel
                </button>
              </div>
            </form>
          ) : items.length === 0 ? (
            <p className={`${mutedText} text-sm`}>
              No Definition of Done yet. Add completion criteria (e.g. "Tests pass") that agents confirm when they finish
              a task.
            </p>
          ) : (
            <ol className="list-decimal space-y-0.5 pl-5 text-sm">
              {items.map((i) => (
                <li key={i.id} className="break-words">
                  {i.text}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </section>
  );
}
