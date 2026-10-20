import {
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

/** Pass to a Select / MultiSelect editor (`open`, `onOpenChange`): it opens with the editor and ends editing when it closes. */
export interface EditablePopup {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export interface EditableValueProps {
  /** Id of the control: the resting button, then the editor's control (so the row's `<label htmlFor>` keeps working). */
  id: string;
  /** What is edited, for the resting button's `aria-label` (`Edit <name>`). */
  name: string;
  /** Resting display (chips / text). */
  children: ReactNode;
  /**
   * The editor, rendered while editing; it must put `id` on its focusable control. A function gets `done`, which ends
   * editing (focus back on the value), for changes that do not close a popup (e.g. the due date's Clear), and `popup`
   * (`open` / `onOpenChange`) for a Select / MultiSelect editor, which then opens right away and ends editing on close.
   */
  editor: ReactNode | ((done: () => void, popup: EditablePopup) => ReactNode);
  /** No editing (a mutation in flight, or no change callback). */
  disabled?: boolean;
}

/**
 * A property value that rests as its display (chips / text in an unstyled button) and turns into its editor on click.
 * The editor opens right away: a Select / MultiSelect editor is controlled through `popup` (open while editing), a plain input is focused (a date input also shows its picker where the browser allows). It goes back to rest
 * when its popup closes (a pick, Esc, a click outside), on Esc, or when focus leaves it with no popup open; focus
 * returns to the resting button unless the user moved it elsewhere.
 */
export function EditableValue({ id, name, children, editor, disabled = false }: EditableValueProps) {
  const [editing, setEditing] = useState(false);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const resting = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);

  const close = (focusBack: boolean) => {
    refocus.current = focusBack;
    setOpen(false);
    setEditing(false);
  };

  useLayoutEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    resting.current?.focus();
  }, [editing]);

  useEffect(() => {
    if (!editing) return;
    const control = box.current?.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`);
    if (!control) return;
    // A popup trigger (Select, MultiSelect) is opened through `open` and Radix places the focus; a plain input is focused.
    if (control.hasAttribute('data-state')) return;
    control.focus();
    if (control instanceof HTMLInputElement && control.type === 'date') {
      try {
        control.showPicker();
      } catch {
        // No user activation left, or not supported: the focused input is enough.
      }
    }
  }, [editing, id]);

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) return;
    // The popup closed (pick, Esc, click outside): keep focus where the user put it, else back on the value.
    const active = document.activeElement;
    close(
      !active ||
        active === document.body ||
        !!box.current?.contains(active) ||
        !!active.closest('[data-radix-popper-content-wrapper]'),
    );
  };

  if (!editing) {
    return (
      <button
        ref={resting}
        id={id}
        type="button"
        aria-label={`Edit ${name}`}
        disabled={disabled}
        onClick={() => {
          setOpen(true);
          setEditing(true);
        }}
        className="-mx-1.5 -my-0.5 inline-flex min-w-0 max-w-full cursor-pointer flex-wrap items-center justify-end gap-1 rounded-ctl px-1.5 py-0.5 text-right hover:bg-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-default disabled:hover:bg-transparent"
      >
        {children}
      </button>
    );
  }

  // `open` is only a popup when the editor is a Select / MultiSelect (its trigger carries Radix's `data-state`).
  const popupOpen = () => open && !!box.current?.querySelector('[data-state]');
  const onKeyDown = (e: KeyboardEvent) => {
    // An open popup handles its own Esc; its closing ends editing through `onOpenChange`.
    if (e.key !== 'Escape' || e.defaultPrevented || popupOpen()) return;
    e.preventDefault();
    close(true);
  };
  const onBlur = (e: FocusEvent) => {
    const next = e.relatedTarget as Node | null;
    // Focus moving inside the editor (date input -> Clear) or into its open (portalled) popup is not leaving it.
    if ((next && box.current?.contains(next)) || popupOpen()) return;
    close(false);
  };

  return (
    <span ref={box} className="-my-1.5 inline-flex min-w-0 justify-end" onKeyDown={onKeyDown} onBlur={onBlur}>
      {typeof editor === 'function' ? editor(() => close(true), { open, onOpenChange }) : editor}
    </span>
  );
}
