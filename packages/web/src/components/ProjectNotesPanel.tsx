import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import { PROJECT_NOTES_MAX, PROJECT_NOTES_SHORT_MAX, type ProjectNotes } from '@awm/shared';
import { ApiError } from '../api/client';
import { useProjectNotes, useSetProjectNotes } from '../api/queries';
import { MarkdownText, MarkdownToggle } from './MarkdownText';
import { useTick } from '../hooks/useTick';
import { timeAgo } from '../lib/format';
import { btn, btnPrimary, card, input } from '../lib/ui';

const editorName = (n: Pick<ProjectNotes, 'updatedByName'>) => n.updatedByName ?? 'you (UI)';

/**
 * Project notes (durable decisions/conventions agents read at registration): view, edit and save with
 * optimistic concurrency. The draft lives in local state from the moment editing starts, so SSE refetches
 * never clobber it; a 409 (someone saved meanwhile) offers "Load latest" or "Overwrite".
 */
export function ProjectNotesPanel({ projectId }: { projectId: string }) {
  const now = useTick(30_000);
  const notes = useProjectNotes(projectId);
  const save = useSetProjectNotes(projectId);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [baseVersion, setBaseVersion] = useState(0);

  const conflict = save.error instanceof ApiError && save.error.status === 409;
  const latest = notes.data;

  const startEdit = () => {
    setDraft(latest?.notes ?? '');
    setBaseVersion(latest?.version ?? 0);
    save.reset();
    setEditing(true);
  };

  const cancel = () => {
    save.reset();
    setEditing(false);
  };

  const submit = (version: number) => {
    if (save.isPending) return;
    save.mutate(
      { text: draft, mode: 'replace', baseVersion: version },
      {
        onSuccess: () => {
          save.reset();
          setEditing(false);
        },
      },
    );
  };

  /** Re-reads the notes (the cached copy may predate the conflicting write). */
  const fresh = async (): Promise<ProjectNotes | undefined> => (await notes.refetch()).data ?? latest;

  /** Discards the draft and continues editing from the latest saved text. */
  const loadLatest = async () => {
    const n = await fresh();
    setDraft(n?.notes ?? '');
    setBaseVersion(n?.version ?? 0);
    save.reset();
  };

  /** Saves the draft over whatever was saved meanwhile. */
  const overwrite = async () => {
    const n = await fresh();
    if (!n) return;
    setBaseVersion(n.version);
    submit(n.version);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (!conflict) submit(baseVersion);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    }
  };

  return (
    <section aria-labelledby="project-notes-heading" className={`${card} mb-4 p-3`}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 id="project-notes-heading" className="text-sm font-semibold">
          Project notes
        </h2>
        {!editing && latest && (
          <div className="flex items-center gap-2">
            {latest.notes && <MarkdownToggle />}
            <button type="button" className={`${btn} px-2 py-0.5 text-xs`} onClick={startEdit}>
              Edit
            </button>
          </div>
        )}
      </div>

      {notes.isPending && <p className="text-sm text-slate-500 dark:text-zinc-400">Loading...</p>}
      {notes.error && <p className="text-sm text-red-600 dark:text-red-400">{notes.error.message}</p>}

      {latest && !editing && (
        <>
          {latest.notes ? (
            <MarkdownText
              source={latest.notes}
              className="max-h-72 overflow-y-auto text-sm text-slate-700 dark:text-zinc-200"
            />
          ) : (
            <p className="text-sm text-slate-500 dark:text-zinc-400">
              No project notes. Agents read these at registration.
            </p>
          )}
          {latest.version > 0 && latest.updatedAt && (
            <p className="mt-2 text-xs text-slate-500 dark:text-zinc-400">
              v{latest.version} · edited by {editorName(latest)} · {timeAgo(latest.updatedAt, now)}
            </p>
          )}
        </>
      )}

      {editing && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit(baseVersion);
          }}
        >
          <textarea
            aria-label="Project notes"
            className={`${input} font-mono text-xs`}
            rows={12}
            value={draft}
            maxLength={PROJECT_NOTES_MAX}
            autoFocus
            placeholder="Decisions and conventions every agent should follow (keep the key rules at the top)."
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <div className="mt-1 flex flex-wrap items-baseline justify-between gap-x-2 text-xs text-slate-500 dark:text-zinc-400">
            <span className={draft.length > PROJECT_NOTES_SHORT_MAX ? 'text-amber-700 dark:text-amber-400' : ''}>
              {draft.length > PROJECT_NOTES_SHORT_MAX
                ? `Agents see the first ${PROJECT_NOTES_SHORT_MAX.toLocaleString('en-US')} chars at registration.`
                : 'Ctrl/Cmd+Enter saves, Esc cancels.'}
            </span>
            <span>
              {draft.length} / {PROJECT_NOTES_MAX}
            </span>
          </div>

          {conflict && (
            <div role="alert" className="mt-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
              <p>
                Notes were changed by {latest ? editorName(latest) : 'someone'} meanwhile
                {latest ? ` (now v${latest.version})` : ''}.
              </p>
              <div className="mt-1.5 flex gap-2">
                <button type="button" className={`${btn} px-2 py-0.5 text-xs`} onClick={() => void loadLatest()}>
                  Load latest
                </button>
                <button
                  type="button"
                  className={`${btn} px-2 py-0.5 text-xs`}
                  disabled={save.isPending}
                  onClick={() => void overwrite()}
                >
                  Overwrite
                </button>
              </div>
            </div>
          )}
          {save.error && !conflict && <p className="mt-2 text-xs text-red-600 dark:text-red-400">{save.error.message}</p>}

          <div className="mt-2 flex justify-end gap-2">
            <button type="button" className={`${btn} px-2 py-1 text-xs`} onClick={cancel}>
              Cancel
            </button>
            <button type="submit" className={`${btnPrimary} px-2 py-1 text-xs`} disabled={save.isPending || conflict}>
              {save.isPending ? 'Saving...' : 'Save'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
