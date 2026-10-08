import { useEffect, useRef, useState } from 'react';
import type { ElementType, ReactNode } from 'react';
import { input } from '../lib/ui';

/**
 * Click-to-edit text. Single line: Enter saves. Multiline: Ctrl/Cmd+Enter saves. Esc cancels, blur saves.
 * `required` (titles): a blank value reverts; otherwise a blank value saves `null` (clears the field).
 * `activation` picks how the display starts editing (`dblclick` for list rows); `editButton` adds a pencil button.
 */
export function InlineText({
  value,
  onSave,
  multiline = false,
  required = false,
  maxLength,
  placeholder,
  label,
  activation = 'click',
  editButton = false,
  disabled = false,
  className = '',
  inputClassName = '',
  as: Display = 'div',
  children,
}: {
  value: string | null;
  onSave: (next: string | null) => void;
  multiline?: boolean;
  required?: boolean;
  maxLength?: number;
  /** Shown (muted) when the value is empty, and as the input placeholder. */
  placeholder?: string;
  /** Accessible name of the input and the edit button. */
  label: string;
  activation?: 'click' | 'dblclick';
  editButton?: boolean;
  disabled?: boolean;
  /** Classes of the display element. */
  className?: string;
  inputClassName?: string;
  /** Element of the display (e.g. `h1`). */
  as?: ElementType;
  /** Custom display of a non-empty value (defaults to the text). */
  children?: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value ?? '');
  // Set once the edit ended (save or cancel), so the blur that follows Enter/Esc does not save again.
  const ended = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (editing) (multiline ? areaRef.current : inputRef.current)?.focus();
  }, [editing, multiline]);

  const start = () => {
    if (disabled) return;
    ended.current = false;
    setDraft(value ?? '');
    setEditing(true);
  };
  const cancel = () => {
    ended.current = true;
    setEditing(false);
  };
  const save = () => {
    if (ended.current) return;
    ended.current = true;
    setEditing(false);
    const v = multiline ? draft.replace(/\s+$/, '') : draft.trim();
    if (!v.trim()) {
      if (!required && value) onSave(null);
      return;
    }
    if (v !== (value ?? '')) onSave(v);
  };

  if (editing) {
    const common = {
      'aria-label': label,
      className: `${input} ${inputClassName}`,
      value: draft,
      maxLength,
      placeholder,
      onBlur: save,
    };
    return multiline ? (
      <div>
        <textarea
          {...common}
          ref={areaRef}
          rows={Math.min(12, Math.max(3, draft.split('\n').length + 1))}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) save();
            if (e.key === 'Escape') cancel();
          }}
        />
        <p className="mt-1 text-xs text-slate-500 dark:text-zinc-400">Ctrl+Enter to save, Esc to cancel</p>
      </div>
    ) : (
      <input
        {...common}
        ref={inputRef}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') save();
          if (e.key === 'Escape') cancel();
        }}
      />
    );
  }

  const display = (
    <Display
      className={`${disabled ? '' : 'cursor-text'} rounded hover:bg-slate-100 dark:hover:bg-zinc-800 ${className}`}
      title={disabled ? undefined : activation === 'dblclick' ? 'Double-click to edit' : 'Click to edit'}
      {...(activation === 'click' ? { onClick: start } : { onDoubleClick: start })}
    >
      {value ? (children ?? value) : <span className="text-slate-400 dark:text-zinc-500">{placeholder}</span>}
    </Display>
  );
  if (!editButton) return display;
  return (
    <div className="flex min-w-0 flex-1 items-start gap-1">
      <div className="min-w-0 flex-1">{display}</div>
      {!disabled && (
        <button
          type="button"
          onClick={start}
          aria-label={`Edit ${label.toLowerCase()}`}
          title="Edit"
          className="shrink-0 rounded px-1 text-xs text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
        >
          {'✎'}
        </button>
      )}
    </div>
  );
}
