import { Button } from '@/components/ui/Button';

/** Previous / "Page X of Y" / Next under the Milestones list (more than one page only). */
export function MilestonesPager({ page, pages, onPage }: { page: number; pages: number; onPage: (page: number) => void }) {
  return (
    <nav aria-label="Milestones pages" className="flex items-center justify-between gap-3">
      <Button disabled={page <= 1} onClick={() => onPage(Math.max(1, page - 1))}>
        Previous
      </Button>
      <span className="text-[13px] text-muted">
        Page {page} of {pages}
      </span>
      <Button disabled={page >= pages} onClick={() => onPage(Math.min(pages, page + 1))}>
        Next
      </Button>
    </nav>
  );
}
