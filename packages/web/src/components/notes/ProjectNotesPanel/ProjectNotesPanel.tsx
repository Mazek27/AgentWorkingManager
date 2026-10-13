import { useState } from 'react';
import { PROJECT_NOTES_MAX, PROJECT_NOTES_SHORT_MAX, type ProjectNotes } from '@awm/shared';
import { useDecisions, useProjectNotes, useSetProjectNotes } from '@/api/queries';
import { MarkdownText } from '@/components/common/MarkdownText';
import { MutationError } from '@/components/common/MutationError';
import { NotesConflictAlert } from '@/components/notes/NotesConflictAlert';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Textarea } from '@/components/ui/Textarea';
import { Toggle } from '@/components/ui/Toggle';
import { Tip } from '@/components/ui/Tooltip';
import { useMarkdownRaw } from '@/hooks/useMarkdownRaw';
import { useTick } from '@/hooks/useTick';
import { timeAgo } from '@/lib/format';
import { isConflict } from '@/lib/common/errors';
import { editorKeyDown } from '@/lib/browser/editorKeys';
import { acceptedDecisionLines } from '@/lib/projects/decisions';
import { editorName, notesRegisterCut, shownCharsLine } from '@/lib/notes/notes';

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
  // The accepted decisions share the register budget with the notes (CONTRACT "Decision log").
  const decisionLines = acceptedDecisionLines(useDecisions(projectId).data ?? []);
  const [raw, setRaw] = useMarkdownRaw();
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

  const written = !!latest && latest.version > 0 && !!latest.updatedAt;
  const cut = notesRegisterCut(draft, decisionLines);
  const shown = latest ? shownCharsLine(latest.notes, decisionLines) : '';

  return (
    <Card as="section" aria-labelledby="project-notes-heading" className={`flex flex-col gap-3 p-5 ${className}`}>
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
              <Tip content={raw ? 'Show rendered Markdown' : 'Show the Markdown source'}>
                <Toggle variant="button" pressed={raw} onPressedChange={setRaw} className="py-[7px]">
                  Raw Markdown
                </Toggle>
              </Tip>
            )}
            <Button variant="primary" onClick={startEdit}>
              Edit
            </Button>
          </div>
        )}
      </div>

      {notes.isPending && <p className="text-sm text-muted">Loading...</p>}
      <MutationError error={notes.error} />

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
          {(written || shown) && (
            <div className="flex flex-wrap justify-between gap-3 border-t border-divider pt-3 text-[13px] text-muted">
              <span className="flex items-center gap-2">
                {written && latest?.updatedAt && (
                  <>
                    <Badge tone="neutral" mono ring>
                      v{latest.version}
                    </Badge>
                    <Badge className="text-muted">
                      edited by {editorName(latest)} · {timeAgo(latest.updatedAt, now)}
                    </Badge>
                  </>
                )}
              </span>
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
                    cut.shared ? ` (${PROJECT_NOTES_SHORT_MAX.toLocaleString('en-US')} shared with the accepted decisions)` : ''
                  }.`
                : 'Esc cancels.'}
            </span>
            <span>
              {draft.length} / {PROJECT_NOTES_MAX}
            </span>
          </div>

          {conflict && (
            <NotesConflictAlert latest={latest} pending={save.isPending} onLoadLatest={() => void loadLatest()} onOverwrite={() => void overwrite()} />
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
