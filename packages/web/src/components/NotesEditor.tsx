import { useState } from 'react';
import { btn, btnPrimary, input } from '../lib/ui';

/**
 * "Edit notes" for task / subtask notes: a textarea with the full text that REPLACES it on save (blank = null).
 * Agents append timestamped notes, so an append made after opening the editor is lost on save (last write wins).
 */
export function NotesEditor({
  notes,
  onSave,
  pending = false,
  error,
  idPrefix,
  buttonClassName = btn,
}: {
  notes: string | null;
  /** Resolves when saved; on rejection the editor stays open (the caller shows the error via `error`). */
  onSave: (notes: string | null) => Promise<unknown>;
  pending?: boolean;
  error?: Error | null;
  idPrefix: string;
  buttonClassName?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  if (!editing) {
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
      setEditing(false);
      return;
    }
    onSave(next).then(
      () => setEditing(false),
      () => {},
    );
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
          if (e.key === 'Escape') setEditing(false);
        }}
      />
      <p className="text-xs text-amber-700 dark:text-amber-300">
        Agents append notes; saving replaces the whole text (empty clears the notes).
      </p>
      {error && <p className="text-xs text-red-600 dark:text-red-400">{error.message}</p>}
      <div className="flex gap-2">
        <button type="button" className={btnPrimary} disabled={pending} onClick={save}>
          {pending ? 'Saving...' : 'Save notes'}
        </button>
        <button type="button" className={btn} onClick={() => setEditing(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}
