import { Tip } from '@/components/ui/Tooltip';

/**
 * Dashed "New project" placeholder card closing the projects grid (spec 1.5 "Dashed placeholder"); opens the
 * same New-project modal as the header button, the `n` hotkey and `?new=1`.
 */
export function NewProjectCard({ onClick }: { onClick: () => void }) {
  return (
    <Tip content="New project (n)">
      <button
        type="button"
        onClick={onClick}
        className="flex min-h-[200px] min-w-0 flex-col items-center justify-center gap-1.5 rounded-card border border-dashed border-dot-idle bg-transparent p-[18px] text-fg-body transition-colors hover:border-col-todo hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <span className="font-semibold">New project</span>
        <span className="max-w-[260px] text-[13px] text-muted">
          Create one here, or let an agent register itself via the MCP server.
        </span>
      </button>
    </Tip>
  );
}
