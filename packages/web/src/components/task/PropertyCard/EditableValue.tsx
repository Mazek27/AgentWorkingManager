import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';

export interface EditableValueProps {
  /** Id of the control: the resting button, then the editor's control (so the row's `<label htmlFor>` keeps working). */
  id: string;
  /** What is edited, for the resting button's `aria-label` (`Edit <name>`). */
  name: string;
  /** Resting display (chips / text). */
  children: ReactNode;
  /**
   * The editor, rendered while editing; it must put `id` on its focusable control. A function gets `done`, which ends
   * editing (focus back on the value), for changes that do not close a popup (e.g. the due date's Clear).
   */
  editor: ReactNode | ((done: () => void) => ReactNode);
  /** No editing (a mutation in flight, or no change callback). */
  disabled?: boolean;
}

/** Radix Select / Popover triggers carry `data-state="open" | "closed"`. */
const isOpen = (el: Element | null | undefined) => el?.getAttribute('data-state') === 'open';

/**
 * A property value that rests as its display (chips / text in an unstyled button) and turns into its editor on click.
 * The editor opens right away: a Radix trigger (Select, MultiSelect) is focused and clicked (it opens on a non-mouse
 * click), a plain input is focused (a date input also shows its picker where the browser allows). It goes back to rest
 * when its popup closes (a pick, Esc, a click outside), on Esc, or when focus leaves it with no popup open; focus
 * returns to the resting button unless the user moved it elsewhere.
 */
export function EditableValue({ id, name, children, editor, disabled = false }: EditableValueProps) {
  const [editing, setEditing] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const resting = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);

  const close = (focusBack: boolean) => {
    refocus.current = focusBack;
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
    control.focus();
    if (!control.hasAttribute('data-state')) {
      if (control instanceof HTMLInputElement && control.type === 'date') {
        try {
          control.showPicker();
        } catch {
          // No user activation left, or not supported: the focused input is enough.
        }
      }
      return;
    }
    if (!isOpen(control)) control.click();
    let wasOpen = isOpen(control);
    const observer = new MutationObserver(() => {
      const open = isOpen(control);
      if (wasOpen && !open) {
        // The popup closed (pick, Esc, click outside): keep focus where the user put it, else back on the value.
        const active = document.activeElement;
        close(!active || active === document.body || !!box.current?.contains(active) || !!active.closest('[data-radix-popper-content-wrapper]'));
      }
      wasOpen = open;
    });
    observer.observe(control, { attributes: true, attributeFilter: ['data-state'] });
    return () => observer.disconnect();
  }, [editing, id]);

  if (!editing) {
    return (
      <button
        ref={resting}
        id={id}
        type="button"
        aria-label={`Edit ${name}`}
        disabled={disabled}
        onClick={() => setEditing(true)}
        className="-mx-1.5 -my-0.5 inline-flex min-w-0 max-w-full cursor-pointer flex-wrap items-center justify-end gap-1 rounded-ctl px-1.5 py-0.5 text-right hover:bg-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-default disabled:hover:bg-transparent"
      >
        {children}
      </button>
    );
  }

  const popupOpen = () => !!box.current?.querySelector('[data-state="open"]');
  const onKeyDown = (e: KeyboardEvent) => {
    // An open popup handles its own Esc; its closing ends editing through the observer.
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
      {typeof editor === 'function' ? editor(() => close(true)) : editor}
    </span>
  );
}
