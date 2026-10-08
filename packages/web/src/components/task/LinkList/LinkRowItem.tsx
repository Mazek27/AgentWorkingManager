import { RemoveButton } from '@/components/task/RemoveButton';
import { Tip } from '@/components/ui/Tooltip';
import type { LinkRow } from '@/lib/links';

/** One row of the link table: the path / short SHA (full value as tooltip), its kind and the unlink button. */
export function LinkRowItem({ row, removing, onRemove }: { row: LinkRow; removing: boolean; onRemove?: () => void }) {
  return (
    <li className="flex items-center justify-between gap-3 border-b border-divider px-4 py-2.5 last:border-b-0">
      <Tip content={row.value}>
        {row.href ? (
          <a href={row.href} target="_blank" rel="noreferrer noopener" className="min-w-0 break-all text-fg hover:text-accent hover:underline">
            {row.text}
          </a>
        ) : (
          <span className="min-w-0 break-all">{row.text}</span>
        )}
      </Tip>
      <span className="flex shrink-0 items-center gap-2 text-muted">
        {row.kind === 'files' ? 'file' : 'commit'}
        {onRemove && <RemoveButton label={`Unlink ${row.value}`} tip="Unlink" className="font-sans" disabled={removing} onClick={onRemove} />}
      </span>
    </li>
  );
}
