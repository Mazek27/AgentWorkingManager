import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon/Icon';

/** Announced (`role="status"`) strip at the top of the canvas while one branch is isolated. */
export function IsolationBanner({ name, onClear }: { name: string; onClear: () => void }) {
  return (
    <div
      role="status"
      // Left of the docked preview (380px + insets): isolation is only on while it is open.
      className="absolute left-3 top-3 z-20 flex max-w-[calc(100%-416px)] items-center gap-2 rounded-board border border-line bg-surface px-3 py-1.5 text-xs text-fg-body"
    >
      <Icon name="eye" className="size-4 shrink-0 text-accent" />
      <span className="min-w-0 truncate">
        <strong className="font-semibold text-fg">Isolated branch: {name} and sub-tree</strong> · Esc or click canvas to
        clear isolation
      </span>
      <Button variant="icon" aria-label="Clear isolation" className="size-6" onClick={onClear}>
        ×
      </Button>
    </div>
  );
}
