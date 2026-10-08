import { Fragment } from 'react';
import { useDisclosure } from '@/hooks/useDisclosure';
import { useHotkeys } from '@/hooks/useHotkeys';
import { SHORTCUTS } from '@/lib/shortcuts';
import { mutedText } from '@/lib/ui';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { Keycap } from '@/components/ui/Keycap';
import { Tip } from '@/components/ui/Tooltip';

/** Sidebar "?" button + the keyboard shortcut cheat-sheet; `?` toggles it from anywhere (not while typing). */
export function ShortcutHelp() {
  const help = useDisclosure();
  useHotkeys(
    {
      '?': (_e, { dialogOpen }) => {
        if (help.open) return help.onClose();
        if (dialogOpen) return false;
        help.onOpen();
      },
    },
    { inDialog: ['?'] },
  );
  return (
    <>
      <Tip content="Keyboard shortcuts (?)">
        <Button variant="icon" onClick={help.onOpen} aria-label="Keyboard shortcuts" className="text-[13px] font-semibold">
          ?
        </Button>
      </Tip>
      <Dialog {...help.dialogProps}>
        <DialogContent title="Keyboard shortcuts">
          <table className="w-full text-sm">
            <tbody>
              {SHORTCUTS.map((s) => (
                <tr key={s.action} className="border-t border-divider first:border-t-0">
                  <td className="py-1.5 pr-3 align-top whitespace-nowrap">
                    {s.keys.map((k, i) => (
                      <Fragment key={k}>
                        {i > 0 && <span className={`mx-1 text-xs ${mutedText}`}>/</span>}
                        <Keycap size="md">{k}</Keycap>
                      </Fragment>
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
        </DialogContent>
      </Dialog>
    </>
  );
}
