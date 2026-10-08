import { useEffect, useRef, useState } from 'react';
import type { ElementType, ReactNode } from 'react';
import { clsx } from 'clsx';
import { editorKeyDown } from '@/lib/editorKeys';
import { inputVariants } from '@/components/ui/Input';
import { Tip } from '@/components/ui/Tooltip';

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
  className,
  inputClassName,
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
      // Plain join (no tailwind-merge): `inputClassName` keeps today's CSS-order result (e.g. SubtaskRow's `py-0.5`
      // loses to the input's `py-2`); WCR-6 decides whether to make it effective.
      className: clsx(inputVariants(), inputClassName),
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
          onKeyDown={editorKeyDown({ onSave: save, onCancel: cancel, preventDefault: false })}
        />
        <p className="mt-1 text-xs text-muted">Ctrl+Enter to save, Esc to cancel</p>
      </div>
    ) : (
      <input
        {...common}
        ref={inputRef}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={editorKeyDown({ onSave: save, onCancel: cancel, save: 'enter', preventDefault: false })}
      />
    );
  }

  const display = (
    <Tip content={disabled ? undefined : activation === 'dblclick' ? 'Double-click to edit' : 'Click to edit'}>
      <Display
        className={clsx(!disabled && 'cursor-text', 'rounded hover:bg-chip', className)}
        {...(activation === 'click' ? { onClick: start } : { onDoubleClick: start })}
      >
        {value ? (children ?? value) : <span className="text-muted">{placeholder}</span>}
      </Display>
    </Tip>
  );
  if (!editButton) return display;
  return (
    <div className="flex min-w-0 flex-1 items-start gap-1">
      <div className="min-w-0 flex-1">{display}</div>
      {!disabled && (
        <Tip content="Edit">
          <button
            type="button"
            onClick={start}
            aria-label={`Edit ${label.toLowerCase()}`}
            className="shrink-0 rounded px-1 text-xs text-muted hover:bg-chip hover:text-fg"
          >
            {'✎'}
          </button>
        </Tip>
      )}
    </div>
  );
}
