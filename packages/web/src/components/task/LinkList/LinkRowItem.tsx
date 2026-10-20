import { LinkAnchor } from '@/components/task/LinkAnchor';
import { RemoveButton } from '@/components/task/RemoveButton';
import type { LinkRow } from '@/lib/links/links';
import { cn } from '@/lib/utils';

/** One row of the link table: the path / short SHA (full value as tooltip), its kind (unless `showKind` is off) and the unlink button. */
export function LinkRowItem({
  row,
  removing,
  onRemove,
  showKind = true,
  plain = false,
}: {
  row: LinkRow;
  removing: boolean;
  onRemove?: () => void;
  showKind?: boolean;
  /** No row divider / padding (the files card pads itself). */
  plain?: boolean;
}) {
  return (
    <li
      className={cn(
        'flex items-center justify-between gap-3',
        !plain && 'border-b border-divider px-4 py-2.5 last:border-b-0',
      )}
    >
      <LinkAnchor
        href={row.href}
        reason={row.reason}
        tip={row.value}
        className="min-w-0 break-all"
        linkClassName="text-fg hover:text-accent hover:underline"
      >
        {row.text}
      </LinkAnchor>
      <span className="flex shrink-0 items-center gap-2 text-muted">
        {showKind && (row.kind === 'files' ? 'file' : 'commit')}
        {onRemove && (
          <RemoveButton
            label={`Unlink ${row.value}`}
            tip="Unlink"
            className="font-sans"
            disabled={removing}
            onClick={onRemove}
          />
        )}
      </span>
    </li>
  );
}
