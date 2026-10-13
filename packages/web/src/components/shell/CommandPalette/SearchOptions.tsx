import { SEARCH_KINDS, type SearchKind, type SearchMode } from '@awm/shared';
import { MultiSelect } from '@/components/ui/MultiSelect';
import { SegmentedControl, type SegmentedOption } from '@/components/ui/SegmentedControl';
import { KIND_LABELS } from '@/lib/nav/search';

const MODE_OPTIONS: SegmentedOption<SearchMode>[] = [
  { id: 'fts', label: 'Keyword', tip: 'Full-text match' },
  { id: 'hybrid', label: 'Semantic', tip: 'Full-text and semantic (embeddings) ranking' },
];

const KIND_OPTIONS = SEARCH_KINDS.map((k) => ({ value: k, label: KIND_LABELS[k] }));

/** The palette's search options row: Keyword / Semantic mode and the kinds filter (empty = all kinds). */
export function SearchOptions({
  mode,
  onMode,
  kinds,
  onKinds,
}: {
  mode: SearchMode;
  onMode(mode: SearchMode): void;
  kinds: readonly SearchKind[];
  onKinds(kinds: SearchKind[]): void;
}) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <SegmentedControl options={MODE_OPTIONS} value={mode} onChange={onMode} aria-label="Search mode" />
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
