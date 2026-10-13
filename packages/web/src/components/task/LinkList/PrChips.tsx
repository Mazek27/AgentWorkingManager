import type { PrSource } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { Icon } from '@/components/ui/Icon';
import { RemoveButton } from '@/components/task/RemoveButton';
import { prLabel, prSourceText } from '@/lib/links/prs';

/** Tooltip of a chip: the URL, plus how it was linked when that was automatic. */
function tipFor(url: string, prSources: PrSource[], now: number): string {
  const how = prSourceText(prSources.find((s) => s.url === url), now);
  return how ? `${url}\n${how}` : url;
}

/**
 * "Pull requests" group of the task's links: one accent chip per PR (`PR #12`, full URL as tooltip), opening in a new
 * tab, with an unlink `x` after each chip when `onRemove` is set.
 */
export function PrChips({
  prs,
  idPrefix,
  onRemove,
  removing = false,
  prSources = [],
}: {
  prs: string[];
  idPrefix: string;
  onRemove?: (url: string) => void;
  removing?: boolean;
  /** How each PR was linked (`TaskDetail.prSources`); a PR without a row is manual and gets no source tip. */
  prSources?: PrSource[];
}) {
  const now = Date.now();
  const headingId = `${idPrefix}-prs-heading`;
  return (
    <section aria-labelledby={headingId} className="space-y-1.5">
      <h3 id={headingId} className="text-xs font-medium text-muted">
        Pull requests
      </h3>
      <ul className="flex flex-wrap gap-1.5">
        {prs.map((url) => (
          <li key={url} className="inline-flex items-center gap-0.5">
            <Badge tone="accent" tip={tipFor(url, prSources, now)}>
              <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline">
                <Icon name="git-pull-request" className="size-3" />
                {prLabel(url)}
              </a>
            </Badge>
            {onRemove && <RemoveButton label={`Unlink ${url}`} tip="Unlink" className="text-xs" disabled={removing} onClick={() => onRemove(url)} />}
          </li>
        ))}
      </ul>
    </section>
  );
}
