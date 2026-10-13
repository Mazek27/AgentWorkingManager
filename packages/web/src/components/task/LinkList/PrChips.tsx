import type { PrSource, PrStatus } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import { PrStatusCaption, PrStatusChip } from '@/components/task/PrStatusChip';
import { RemoveButton } from '@/components/task/RemoveButton';
import { prLabel, prSourceText } from '@/lib/links/prs';

/** Tooltip of a chip: the URL, plus how it was linked when that was automatic. */
function tipFor(url: string, prSources: PrSource[], now: number): string {
  const how = prSourceText(prSources.find((s) => s.url === url), now);
  return how ? `${url}\n${how}` : url;
}

/**
 * "Pull requests" group of the task's links: one accent chip per PR (`PR #12`, full URL as tooltip plus how it was
 * linked when that was automatic, from `prSources`), opening in a new tab, followed by its state chip (CI dot, see PrStatusChip) and a muted caption (CI text, updated age) when `statuses`
 * has one, with an unlink `x` after each chip when `onRemove` is set. `onRefresh` adds an icon-only Refresh button to the heading (refetch from GitHub).
 */
export function PrChips({
  prs,
  idPrefix,
  onRemove,
  removing = false,
  prSources = [],
  statuses,
  onRefresh,
  refreshing = false,
}: {
  prs: string[];
  idPrefix: string;
  onRemove?: (url: string) => void;
  removing?: boolean;
  /** How each PR was linked (`TaskDetail.prSources`); a PR without a row is manual and gets no source tip. */
  prSources?: PrSource[];
  /** Cached PR status rows (`TaskDetail.prStatuses`); a PR without a row shows no status chip. */
  statuses?: readonly PrStatus[];
  onRefresh?: () => void;
  refreshing?: boolean;
}) {
  const now = Date.now();
  const headingId = `${idPrefix}-prs-heading`;
  const byUrl = new Map((statuses ?? []).map((s) => [s.url, s]));
  return (
    <section aria-labelledby={headingId} className="space-y-1.5">
      <div className="flex items-center gap-1">
        <h3 id={headingId} className="text-xs font-medium text-muted">
          Pull requests
        </h3>
        {onRefresh && (
          <Tip content="Refresh the status from GitHub">
            <Button
              variant="icon"
              className="size-6"
              aria-label={refreshing ? 'Refreshing pull request status' : 'Refresh pull request status'}
              disabled={refreshing}
              onClick={onRefresh}
            >
              <Icon name="refresh" className={refreshing ? 'size-3 animate-spin' : 'size-3'} />
            </Button>
          </Tip>
        )}
      </div>
      <ul className="flex flex-wrap gap-1.5">
        {prs.map((url) => {
          const status = byUrl.get(url);
          return (
            <li key={url} className="inline-flex items-center gap-1">
              <Badge tone="accent" tip={tipFor(url, prSources, now)}>
                <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline">
                  <Icon name="git-pull-request" className="size-3" />
                  {prLabel(url)}
                </a>
              </Badge>
              {status && (
                <>
                  <PrStatusChip status={status} />
                  <PrStatusCaption status={status} />
                </>
              )}
              {onRemove && <RemoveButton label={`Unlink ${url}`} tip="Unlink" className="text-xs" disabled={removing} onClick={() => onRemove(url)} />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
