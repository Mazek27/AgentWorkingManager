import { useState } from 'react';
import { useHotkeys } from '../hooks/useHotkeys';
import { SHORTCUTS } from '../lib/shortcuts';
import { mutedText } from '../lib/ui';
import { Modal } from './Modal';

const kbd =
  'inline-block min-w-6 rounded border border-slate-300 bg-slate-50 px-1.5 py-0.5 text-center font-mono text-xs dark:border-zinc-600 dark:bg-zinc-800';

/** Header "?" button + the keyboard shortcut cheat-sheet; `?` toggles it from anywhere (not while typing). */
export function ShortcutHelp() {
  const [open, setOpen] = useState(false);
  useHotkeys(
    {
      '?': (_e, { dialogOpen }) => {
        if (open) return setOpen(false);
        if (dialogOpen) return false;
        setOpen(true);
      },
    },
    { inDialog: ['?'] },
  );
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Keyboard shortcuts"
        title="Keyboard shortcuts (?)"
        className="hidden rounded px-1.5 py-1 text-xs sm:inline-block font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
      >
        ?
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title="Keyboard shortcuts">
        <table className="w-full text-sm">
          <tbody>
            {SHORTCUTS.map((s) => (
              <tr key={s.action} className="border-t border-slate-100 first:border-t-0 dark:border-zinc-800">
                <td className="py-1.5 pr-3 align-top whitespace-nowrap">
                  {s.keys.map((k, i) => (
                    <span key={k}>
                      {i > 0 && <span className={`mx-1 text-xs ${mutedText}`}>/</span>}
                      <kbd className={kbd}>{k}</kbd>
                    </span>
                  ))}
                </td>
                <td className="py-1.5">
                  {s.action}
                  <span className={`block text-xs ${mutedText}`}>{s.where}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className={`mt-3 text-xs ${mutedText}`}>Shortcuts are off while typing in a field or while a dialog is open.</p>
      </Modal>
    </>
  );
}
