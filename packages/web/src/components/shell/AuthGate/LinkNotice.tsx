import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';

/** Dismissible notice above the app after a `#token=` link failed on a board that works without a token. */
export function LinkNotice({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  return (
    <div
      role="alert"
      className="fixed inset-x-4 bottom-4 z-50 mx-auto flex max-w-md items-start gap-2 rounded-md border border-line bg-amber-chip px-3 py-2 text-sm text-amber-text shadow-lg"
    >
      <span className="min-w-0">{message}</span>
      <Tip content="Dismiss">
        <Button variant="icon" className="size-5 shrink-0 text-amber-text" onClick={onDismiss} aria-label="Dismiss">
          <Icon name="close" />
        </Button>
      </Tip>
    </div>
  );
}
