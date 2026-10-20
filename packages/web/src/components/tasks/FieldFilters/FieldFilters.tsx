import type { CustomField, FieldFilterClause } from '@awm/shared';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Label } from '@/components/ui/Label';
import { MultiSelect } from '@/components/ui/MultiSelect';
import { Select } from '@/components/ui/Select';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import {
  boolClause,
  boolValue,
  choiceValue,
  clauseOf,
  filterableFields,
  pickChoice,
  rangeBounds,
  rangeClause,
  unknownClauses,
  withClause,
} from '@/lib/fields/fieldFilters';
import type { FilterChange } from '@/lib/tasks/taskFilters';

const FILTER_SELECT = 'w-auto max-w-48 cursor-pointer';

const boolOptions = (name: string) => [
  { value: '', label: `${name}: any` },
  { value: 'true', label: `${name}: Yes` },
  { value: 'false', label: `${name}: No` },
];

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
  // The URL changed from elsewhere (Clear, Back/Forward, a saved view): show it.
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
    <>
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
    </>
  );
}

/**
 * One filter control per live, filterable custom field (choice / multi-choice: multi-select with "None"; boolean:
 * Any / Yes / No; number and date: a range; text has none, the search box matches it). A clause naming a field that
 * has no control stays in the URL and shows as a removable "Unknown field filter" chip. `fields` undefined = still
 * loading (nothing is shown, so no chip flashes).
 */
export function FieldFilters({
  fields,
  clauses,
  onChange,
}: {
  fields: readonly CustomField[] | undefined;
  clauses: readonly FieldFilterClause[];
  onChange: FilterChange;
}) {
  if (!fields) return null;
  const set = (fieldId: string, next: FieldFilterClause | null) =>
    onChange({ fields: withClause(clauses, fieldId, next) }, next?.op === 'range' ? { replace: true } : undefined);
  const unknown = unknownClauses(clauses, fields);
  return (
    <>
      {filterableFields(fields).map((field) => {
        const clause = clauseOf(clauses, field.id);
        switch (field.type) {
          case 'choice':
          case 'multi_choice': {
            const known = new Set(field.options.map((o) => o.id));
            const picked = choiceValue(clause);
            const options = [
              { value: 'none', label: 'None', textValue: 'None' },
              ...field.options.map((o) => ({ value: o.id, label: o.name, textValue: o.name })),
              ...picked
                .filter((v) => v !== 'none' && !known.has(v))
                .map((v) => ({ value: v, label: 'Unknown option', textValue: 'Unknown option' })),
            ];
            return (
              <MultiSelect
                key={field.id}
                aria-label={field.name}
                size="sm"
                className={FILTER_SELECT}
                value={picked}
                onValueChange={(next) => set(field.id, pickChoice(field.id, clause, next))}
                options={options}
                placeholder={`${field.name}: all`}
                summary={(p) => `${field.name}: ${p.map((o) => o.textValue).join(', ')}`}
              />
            );
          }
          case 'boolean':
            return (
              <Select
                key={field.id}
                aria-label={field.name}
                size="sm"
                className={FILTER_SELECT}
                value={boolValue(clause)}
                onValueChange={(v) => set(field.id, boolClause(field.id, v))}
                options={boolOptions(field.name)}
              />
            );
          case 'number':
          case 'date':
            return (
              <RangeFilter key={field.id} field={field} clause={clause} onClause={(next) => set(field.id, next)} />
            );
          default:
            return null;
        }
      })}
      {unknown.map((c) => (
        <Button key={c.fieldId} aria-label="Remove unknown field filter" onClick={() => set(c.fieldId, null)}>
          Unknown field filter ×
        </Button>
      ))}
    </>
  );
}
