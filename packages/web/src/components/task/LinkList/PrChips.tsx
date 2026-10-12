import { Badge } from '@/components/ui/Badge';
import { Icon } from '@/components/ui/Icon';
import { prLabel } from '@/lib/links/prs';

/** "Pull requests" group of the task's links: one accent chip per PR (`PR #12`, full URL as tooltip), opening in a new tab. */
export function PrChips({ prs, idPrefix }: { prs: string[]; idPrefix: string }) {
  const headingId = `${idPrefix}-prs-heading`;
  return (
    <section aria-labelledby={headingId} className="space-y-1.5">
      <h3 id={headingId} className="text-xs font-medium text-muted">
        Pull requests
      </h3>
      <ul className="flex flex-wrap gap-1.5">
        {prs.map((url) => (
          <li key={url}>
            <Badge tone="accent" tip={url}>
              <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline">
                <Icon name="git-pull-request" className="size-3" />
                {prLabel(url)}
              </a>
            </Badge>
          </li>
        ))}
      </ul>
    </section>
  );
}
