import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import { PROJECT_NOTES_MAX, PROJECT_NOTES_SHORT_MAX, type ProjectNotes } from '@awm/shared';
import { ApiError } from '@/api/client';
import { useProjectNotes, useSetProjectNotes } from '@/api/queries';
import { MarkdownText } from '@/components/common/MarkdownText';
import { useMarkdownRaw } from '@/hooks/useMarkdownRaw';
import { useTick } from '@/hooks/useTick';
import { editorName, notesMeta, shownCharsLine } from '@/lib/notes';
import { btn, btnPrimary, card, input } from '@/lib/ui';

/** Small secondary button (`padding 6px 12px`) of the card header. */
const headerBtn = `${btn} px-3 py-1.5`;
/** Small primary button of the card header ("Edit", "Save"). */
const headerBtnPrimary = `${btnPrimary} min-h-0 px-3 py-1.5`;

/**
 * Project notes card (durable decisions/conventions agents read at registration): rendered Markdown with a
 * Raw Markdown toggle, edit and save with optimistic concurrency. The draft lives in local state from the
 * moment editing starts, so SSE refetches never clobber it; a 409 (someone saved meanwhile) offers
 * "Load latest" or "Overwrite".
 */
export function ProjectNotesPanel({ projectId, className = '' }: { projectId: string; className?: string }) {
  const now = useTick(30_000);
  const notes = useProjectNotes(projectId);
  const save = useSetProjectNotes(projectId);
  const [raw, setRaw] = useMarkdownRaw();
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

  const meta = latest ? notesMeta(latest, now) : '';
  const shown = latest ? shownCharsLine(latest.notes) : '';

  return (
    <section aria-labelledby="project-notes-heading" className={`${card} flex flex-col gap-3 p-5 ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h2 id="project-notes-heading" className="text-base font-semibold">
            Project notes
          </h2>
          <span className="text-[13px] text-muted">Agents read these when they register. Keep the key rules at the top.</span>
        </div>
        {!editing && latest && (
          <div className="flex gap-2">
            {latest.notes && (
              <button
                type="button"
                className={`${headerBtn} ${raw ? 'bg-surface-muted font-semibold' : ''}`}
                aria-pressed={raw}
                title={raw ? 'Show rendered Markdown' : 'Show the Markdown source'}
                onClick={() => setRaw(!raw)}
              >
                Raw Markdown
              </button>
            )}
            <button type="button" className={headerBtnPrimary} onClick={startEdit}>
              Edit
            </button>
          </div>
        )}
      </div>

      {notes.isPending && <p className="text-sm text-muted">Loading...</p>}
      {notes.error && <p className="text-sm text-red-text">{notes.error.message}</p>}

      {latest && !editing && (
        <>
          <div className="border-t border-divider pt-3">
            {latest.notes ? (
              <MarkdownText
                source={latest.notes}
                className="max-w-[720px] text-[15px] leading-[1.55] text-prose [&_h4]:text-[15px] [&_h4]:font-bold [&_li]:my-0.5"
              />
            ) : (
              <p className="text-sm text-muted">No project notes yet. Agents read these at registration.</p>
            )}
          </div>
          {(meta || shown) && (
            <div className="flex flex-wrap justify-between gap-3 border-t border-divider pt-3 text-[13px] text-muted">
              <span>{meta}</span>
              <span>{shown}</span>
            </div>
          )}
        </>
      )}

      {editing && (
        <form
          className="flex flex-col gap-2 border-t border-divider pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            submit(baseVersion);
          }}
        >
          <textarea
            aria-label="Project notes"
            className={`${input} font-mono text-xs`}
            rows={14}
            value={draft}
            maxLength={PROJECT_NOTES_MAX}
            autoFocus
            placeholder="Decisions and conventions every agent should follow (keep the key rules at the top)."
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs text-muted">
            <span className={draft.length > PROJECT_NOTES_SHORT_MAX ? 'text-amber-text' : ''}>
              {draft.length > PROJECT_NOTES_SHORT_MAX
                ? `Agents see the first ${PROJECT_NOTES_SHORT_MAX.toLocaleString('en-US')} chars at registration.`
                : 'Ctrl/Cmd+Enter saves, Esc cancels.'}
            </span>
            <span>
              {draft.length} / {PROJECT_NOTES_MAX}
            </span>
          </div>

          {conflict && (
            <div role="alert" className="rounded-ctl border border-amber-bar/50 bg-amber-chip p-2.5 text-xs text-amber-text">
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
          {save.error && !conflict && <p className="text-xs text-red-text">{save.error.message}</p>}

          <div className="flex justify-end gap-2">
            <button type="button" className={headerBtn} onClick={cancel}>
              Cancel
            </button>
            <button type="submit" className={headerBtnPrimary} disabled={save.isPending || conflict}>
              {save.isPending ? 'Saving...' : 'Save'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
