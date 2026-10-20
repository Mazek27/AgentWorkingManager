import { Button } from '@/components/ui/Button';

/** Previous / "Page X of Y" / Next under the Milestones list (centred, top hairline; also "Page 1 of 1"). */
export function MilestonesPager({
  page,
  pages,
  onPage,
}: {
  page: number;
  pages: number;
  onPage: (page: number) => void;
}) {
  return (
    <nav
      aria-label="Milestones pages"
      className="flex items-center justify-center gap-3.5 border-t border-divider px-5 py-3 text-[13px] text-muted"
    >
      <Button variant="link" disabled={page <= 1} onClick={() => onPage(Math.max(1, page - 1))}>
        Previous
      </Button>
      <span>
        Page {page} of {pages}
      </span>
      <Button variant="link" disabled={page >= pages} onClick={() => onPage(Math.min(pages, page + 1))}>
        Next
      </Button>
    </nav>
  );
}
