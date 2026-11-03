import type { CustomField, FieldFilterClause } from '@awm/shared';
import { useEffect, useRef, useState } from 'react';
import { Input } from '@/components/ui/Input';
import { Label } from '@/components/ui/Label';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { clauseOf, filterableFields, rangeBounds, rangeClause, withClause } from '@/lib/fields/fieldFilters';
import type { FilterChange } from '@/lib/tasks/taskFilters';

/** Two inputs (min / max number, from / to date), written to the URL 250 ms after the last change. */
function RangeFilter({
  field,
  clause,
  onClause,
}: {
  field: CustomField;
  clause: FieldFilterClause | undefined;
  onClause: (next: FieldFilterClause | null) => void;
}) {
  const url = rangeBounds(clause);
  const [text, setText] = useState(url);
  const [synced, setSynced] = useState(url);
  // The URL changed from elsewhere (chip, Clear all, Back/Forward, a saved view): show it.
  if (url.min !== synced.min || url.max !== synced.max) {
    setSynced(url);
    setText(url);
  }
  const debounced = useDebouncedValue(text, 250);
  const latest = useRef({ url, onClause });
  latest.current = { url, onClause };
  useEffect(() => {
    const cur = latest.current.url;
    if (debounced.min !== cur.min || debounced.max !== cur.max) {
      latest.current.onClause(rangeClause(field.id, debounced.min, debounced.max));
    }
  }, [debounced, field.id]);

  const type = field.type === 'date' ? 'date' : 'number';
  const [lo, hi] = field.type === 'date' ? ['from', 'to'] : ['min', 'max'];
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Label variant="inline">
        {field.name}
        <Input
          size="sm"
          inline
          type={type}
          aria-label={`${field.name} ${lo}`}
          value={text.min}
          onChange={(e) => setText((t) => ({ ...t, min: e.target.value }))}
        />
      </Label>
      <Label variant="inline">
        {field.type === 'date' ? 'to' : '-'}
        <Input
          size="sm"
          inline
          type={type}
          aria-label={`${field.name} ${hi}`}
          value={text.max}
          onChange={(e) => setText((t) => ({ ...t, max: e.target.value }))}
        />
      </Label>
    </div>
  );
}

/** The filters that are ranges, not choices: "Updated from / to" and one range per number / date custom field. */
export function FilterRanges({
  from,
  to,
  fields,
  clauses,
  onChange,
}: {
  from: string;
  to: string;
  fields: readonly CustomField[] | undefined;
  clauses: readonly FieldFilterClause[];
  onChange: FilterChange;
}) {
  const ranged = filterableFields(fields ?? []).filter((f) => f.type === 'number' || f.type === 'date');
  return (
    <div className="flex flex-col gap-2 border-t border-line px-2 pt-2" data-slot="filter-ranges">
      <div className="flex flex-wrap items-center gap-2">
        <Label variant="inline">
          Updated
          <Input
            size="sm"
            inline
            type="date"
            aria-label="Updated from"
            value={from}
            max={to || undefined}
            onChange={(e) => onChange({ from: e.target.value })}
          />
        </Label>
        <Label variant="inline">
          to
          <Input
            size="sm"
            inline
            type="date"
            aria-label="Updated to"
            value={to}
            min={from || undefined}
            onChange={(e) => onChange({ to: e.target.value })}
          />
        </Label>
      </div>
      {ranged.map((f) => (
        <RangeFilter
          key={f.id}
          field={f}
          clause={clauseOf(clauses, f.id)}
          onClause={(next) => onChange({ fields: withClause(clauses, f.id, next) }, { replace: true })}
        />
      ))}
    </div>
  );
}
