import { SEARCH_KINDS, type SearchKind } from '@awm/shared';
import { MultiSelect } from '@/components/ui/MultiSelect';
import { KIND_LABELS } from '@/lib/nav/search';

const KIND_OPTIONS = SEARCH_KINDS.map((k) => ({ value: k, label: KIND_LABELS[k] }));

/** The palette's search options row: the kinds filter (empty = all kinds). */
export function SearchOptions({
  kinds,
  onKinds,
}: {
  kinds: readonly SearchKind[];
  onKinds(kinds: SearchKind[]): void;
}) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <MultiSelect
        aria-label="Result kinds"
        options={KIND_OPTIONS}
        value={kinds}
        onValueChange={(v) => onKinds(v as SearchKind[])}
        placeholder="All kinds"
        noun={['kind', 'kinds']}
        size="sm"
      />
    </div>
  );
}
