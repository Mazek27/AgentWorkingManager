import { useState } from 'react';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Textarea } from '@/components/ui/Textarea';
import { editorKeyDown } from '@/lib/editorKeys';
import { normalizeNotes } from '@/lib/taskEdit';

export interface NotesEditorProps {
  notes: string | null;
  /** Resolves when saved; on rejection the editor stays open (the caller shows the error via `error`). */
  onSave: (notes: string | null) => Promise<unknown>;
  /** Called when the editor closes (saved, unchanged or cancelled). */
  onClose: () => void;
  pending?: boolean;
  error?: Error | null;
  idPrefix: string;
}

/**
 * Replace-all editor of task / subtask notes: a textarea with the full text that REPLACES it on save (blank = null).
 * Agents append timestamped notes, so an append made after opening the editor is lost on save (last write wins).
 * The caller mounts it only while editing; Ctrl/Cmd+Enter saves, Esc cancels.
 */
export function NotesEditor({ notes, onSave, onClose, pending = false, error, idPrefix }: NotesEditorProps) {
  const [draft, setDraft] = useState(notes ?? '');
  const save = () => {
    const next = normalizeNotes(draft);
    if ((next ?? '') === (normalizeNotes(notes ?? '') ?? '')) {
      onClose();
      return;
    }
    onSave(next).then(onClose, () => {});
  };
  return (
    <div className="space-y-2">
      <label htmlFor={`${idPrefix}-notes-edit`} className="sr-only">
        Notes
      </label>
      <Textarea
        id={`${idPrefix}-notes-edit`}
        mono
        rows={Math.min(16, Math.max(4, draft.split('\n').length + 1))}
        maxLength={20000}
        value={draft}
        autoFocus
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={editorKeyDown({ onSave: save, onCancel: onClose })}
      />
      <p className="text-xs text-amber-text">Agents append notes; saving replaces the whole text (empty clears the notes).</p>
      <MutationError error={error} size="xs" />
      <div className="flex gap-2">
        <Button variant="primary" disabled={pending} onClick={save}>
          {pending ? 'Saving...' : 'Save notes'}
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </div>
  );
}
