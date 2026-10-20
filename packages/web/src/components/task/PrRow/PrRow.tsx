import type { PrSource, PrStatus } from '@awm/shared';
import { PrStatusCaption, PrStatusChip } from '@/components/task/PrStatusChip';
import { RemoveButton } from '@/components/task/RemoveButton';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import { useTick } from '@/hooks/useTick';
import { prLabel, prSourceText } from '@/lib/links/prs';

/**
 * One linked pull request of the Commits / PRs section: PR icon, `owner/repo#152` link (the URL as tooltip, plus how
 * it was linked when that was automatic, from `source`), the State chip (CI dot, see PrStatusChip) and a muted caption
 * `checks passed · updated 4m ago` (failed checks in red; an unknown row shows its last error). Without a `status`
 * (GitHub not configured) the link shows the short `PR #12` label only. `onRemove` adds the unlink button.
 */
export function PrRow({
  url,
  status,
  source,
  onRemove,
  removing = false,
}: {
  url: string;
  /** Cached PR status row (`TaskDetail.prStatuses`); none = no chip and no caption. */
  status?: PrStatus;
  /** How the PR was linked (`TaskDetail.prSources`); none or manual = URL only as tip. */
  source?: PrSource;
  onRemove?: (url: string) => void;
  removing?: boolean;
}) {
  const now = useTick(60_000);
  const how = prSourceText(source, now);
  const label = status ? `${status.repo}#${status.number}` : prLabel(url);
  return (
    <li className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px]">
      <Icon name="git-pull-request" className="size-3.5 shrink-0 text-muted" />
      <Tip content={how ? `${url}\n${how}` : url}>
        <a href={url} target="_blank" rel="noreferrer" className="text-accent hover:underline">
          {label}
        </a>
      </Tip>
      {status && <PrStatusChip status={status} />}
      {status && <PrStatusCaption status={status} />}
      {onRemove && (
        <RemoveButton
          label={`Unlink ${url}`}
          tip="Unlink"
          className="ml-auto text-xs"
          disabled={removing}
          onClick={() => onRemove(url)}
        />
      )}
    </li>
  );
}
