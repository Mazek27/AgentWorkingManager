/**
 * Dashed "New project" placeholder card closing the projects grid (spec 1.5 "Dashed placeholder"); opens the
 * same New-project modal as the header button and `?new=1`.
 */
export function NewProjectCard({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-h-[180px] min-w-0 items-center justify-center rounded-card border-[1.5px] border-dashed border-dot-idle bg-transparent p-[18px] text-sm font-semibold text-muted transition-colors hover:border-col-todo hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      + New project
    </button>
  );
}
