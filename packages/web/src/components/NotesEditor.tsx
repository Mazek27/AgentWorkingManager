import { useState } from 'react';
import { btn, btnPrimary, input } from '../lib/ui';

/**
 * "Edit notes" for task / subtask notes: a textarea with the full text that REPLACES it on save (blank = null).
 * Agents append timestamped notes, so an append made after opening the editor is lost on save (last write wins).
 *
 * Controlled form (task page): mount it with `open` only while editing and pass `onClose`; it then starts in edit
 * mode with the current notes and renders no "Edit notes" button of its own.
 */
export function NotesEditor({
  notes,
  onSave,
  pending = false,
  error,
  idPrefix,
  buttonClassName = btn,
  open,
  onClose,
}: {
  notes: string | null;
  /** Resolves when saved; on rejection the editor stays open (the caller shows the error via `error`). */
  onSave: (notes: string | null) => Promise<unknown>;
  pending?: boolean;
  error?: Error | null;
  idPrefix: string;
  buttonClassName?: string;
  /** Controlled: start editing immediately (the caller mounts the editor only while editing). */
  open?: boolean;
  /** Controlled: called when the editor closes (saved or cancelled). */
  onClose?: () => void;
}) {
  const [editing, setEditing] = useState(open ?? false);
  const [draft, setDraft] = useState(open ? (notes ?? '') : '');
  const close = () => {
    setEditing(false);
    onClose?.();
  };

  if (!editing) {
    if (open !== undefined) return null;
    return (
      <button
        type="button"
        className={buttonClassName}
        onClick={() => {
          setDraft(notes ?? '');
          setEditing(true);
        }}
      >
        Edit notes
      </button>
    );
  }
  const save = () => {
    const next = draft.trim() ? draft.replace(/\s+$/, '') : null;
    if ((next ?? '') === (notes ?? '').replace(/\s+$/, '')) {
      close();
      return;
    }
    onSave(next).then(close, () => {});
  };
  return (
    <div className="space-y-2">
      <label htmlFor={`${idPrefix}-notes-edit`} className="sr-only">
        Notes
      </label>
      <textarea
        id={`${idPrefix}-notes-edit`}
        className={`${input} font-mono text-xs`}
        rows={Math.min(16, Math.max(4, draft.split('\n').length + 1))}
        maxLength={20000}
        value={draft}
        autoFocus
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) save();
          if (e.key === 'Escape') close();
        }}
      />
      <p className="text-xs text-amber-text">Agents append notes; saving replaces the whole text (empty clears the notes).</p>
      {error && <p className="text-xs text-red-text">{error.message}</p>}
      <div className="flex gap-2">
        <button type="button" className={btnPrimary} disabled={pending} onClick={save}>
          {pending ? 'Saving...' : 'Save notes'}
        </button>
        <button type="button" className={btn} onClick={close}>
          Cancel
        </button>
      </div>
    </div>
  );
}
