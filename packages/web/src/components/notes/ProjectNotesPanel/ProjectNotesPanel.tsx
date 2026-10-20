import { PROJECT_NOTES_MAX, PROJECT_NOTES_SHORT_MAX, type ProjectNotes } from '@awm/shared';
import { useState } from 'react';
import { useDecisions, useProjectNotes, useSetProjectNotes } from '@/api/queries';
import { MarkdownText } from '@/components/common/MarkdownText';
import { MarkdownToggle } from '@/components/common/MarkdownToggle';
import { MutationError } from '@/components/common/MutationError';
import { NotesConflictAlert } from '@/components/notes/NotesConflictAlert';
import { NotesHeaderMeta } from '@/components/notes/NotesHeaderMeta';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Textarea } from '@/components/ui/Textarea';
import { useTick } from '@/hooks/useTick';
import { editorKeyDown } from '@/lib/browser/editorKeys';
import { isConflict } from '@/lib/common/errors';
import { notesRegisterCut, shownCharsLine } from '@/lib/notes/notes';
import { acceptedDecisionLines } from '@/lib/projects/decisions';

/**
 * Project notes card (durable decisions/conventions agents read at registration): rendered Markdown with a
 * Raw Markdown toggle, edit and save with optimistic concurrency. The draft lives in local state from the
 * moment editing starts, so live-update refetches never clobber it; a 409 (someone saved meanwhile) offers
 * "Load latest" or "Overwrite".
 */
export function ProjectNotesPanel({ projectId, className = '' }: { projectId: string; className?: string }) {
  const now = useTick(30_000);
  const notes = useProjectNotes(projectId);
  const save = useSetProjectNotes(projectId);
  // The accepted decisions share the register budget with the notes (CONTRACT "Decision log").
  const decisionLines = acceptedDecisionLines(useDecisions(projectId).data ?? []);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [baseVersion, setBaseVersion] = useState(0);

  const conflict = isConflict(save.error);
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

  const onKeyDown = editorKeyDown({ onCancel: cancel });

  const cut = notesRegisterCut(draft, decisionLines);
  const shown = latest ? shownCharsLine(latest.notes, decisionLines) : '';

  return (
    <Card as="section" aria-labelledby="project-notes-heading" className={`flex flex-col gap-3 p-5 ${className}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="project-notes-heading" className="text-base font-semibold">
          Project notes
        </h2>
        {latest && <NotesHeaderMeta notes={latest} now={now} />}
        <span className="flex-1" />
        {!editing && latest && (
          <>
            {latest.notes && <MarkdownToggle />}
            <Button size="sm" onClick={startEdit}>
              Edit
            </Button>
          </>
        )}
      </div>

      {notes.isPending && <p className="text-sm text-muted">Loading...</p>}
      <MutationError error={notes.error} />

      {latest && !editing && (
        <>
          <div className="rounded-ctl bg-bg px-3.5 py-3">
            {latest.notes ? (
              <MarkdownText
                source={latest.notes}
                className="max-w-[720px] text-[13px] leading-[1.6] text-prose [&_h4]:text-[13px] [&_h4]:font-bold [&_li]:my-0.5"
              />
            ) : (
              <p className="text-sm text-muted">No project notes yet. Agents read these at registration.</p>
            )}
          </div>
          {shown && <p className="text-[13px] text-muted">{shown}</p>}
        </>
      )}

      {editing && (
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            submit(baseVersion);
          }}
        >
          <Textarea
            aria-label="Project notes"
            mono
            rows={14}
            value={draft}
            maxLength={PROJECT_NOTES_MAX}
            autoFocus
            placeholder="Decisions and conventions every agent should follow (keep the key rules at the top)."
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs text-muted">
            <span className={cut.truncated ? 'text-amber-text' : ''}>
              {cut.truncated
                ? `Agents see about the first ${cut.budget.toLocaleString('en-US')} chars at registration${
                    cut.shared
                      ? ` (${PROJECT_NOTES_SHORT_MAX.toLocaleString('en-US')} shared with the accepted decisions)`
                      : ''
                  }.`
                : 'Esc cancels.'}
            </span>
            <span>
              {draft.length} / {PROJECT_NOTES_MAX}
            </span>
          </div>

          {conflict && (
            <NotesConflictAlert
              latest={latest}
              pending={save.isPending}
              onLoadLatest={() => void loadLatest()}
              onOverwrite={() => void overwrite()}
            />
          )}
          {!conflict && <MutationError error={save.error} size="xs" />}

          <div className="flex justify-end gap-2">
            <Button onClick={cancel}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={save.isPending || conflict}>
              {save.isPending ? 'Saving...' : 'Save'}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}
