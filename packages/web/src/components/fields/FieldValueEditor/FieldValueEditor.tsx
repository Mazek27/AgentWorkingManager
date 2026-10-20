import { type CustomField, type FieldValue, isChoiceFieldType, parseFieldValue } from '@awm/shared';
import { useState } from 'react';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { MultiSelect } from '@/components/ui/MultiSelect';
import { Select } from '@/components/ui/Select';
import { Toggle } from '@/components/ui/Toggle';
import { isEmptyValue } from '@/lib/fields/fields';
import { cn } from '@/lib/utils';

export interface FieldValueEditorProps {
  field: CustomField;
  /** The current value (option ids for choice types); null / undefined = unset. */
  value: FieldValue | null | undefined;
  /** The new value (option ids for choice types); null clears it. Called only when the value changed. */
  onChange: (value: FieldValue | null) => void;
  disabled?: boolean;
  /** Id of the control (for the label's `htmlFor`). */
  id: string;
  className?: string;
}

const same = (a: FieldValue | null | undefined, b: FieldValue | null | undefined) =>
  JSON.stringify(isEmptyValue(a) ? null : a) === JSON.stringify(isEmptyValue(b) ? null : b);

/** The draft text of a text / number / date value. */
const toDraft = (value: FieldValue | null | undefined): string => (isEmptyValue(value) ? '' : String(value));

/** text / number / date: an input committed on blur or Enter (inside the input only; no global shortcut). */
function TypedInput({ field, value, onChange, disabled, id, className }: FieldValueEditorProps) {
  const [draft, setDraft] = useState(toDraft(value));
  const [error, setError] = useState<Error | null>(null);
  const commit = () => {
    const parsed = parseFieldValue(field, draft, 'id');
    if (!parsed.ok) {
      setError(new Error(parsed.error));
      return;
    }
    setError(null);
    if (!same(parsed.value, value)) onChange(parsed.value);
  };
  return (
    <div className={cn('flex min-w-0 flex-col gap-1', className)}>
      <Input
        id={id}
        size="sm"
        type={field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text'}
        step={field.type === 'number' ? 'any' : undefined}
        maxLength={field.type === 'text' ? 2000 : undefined}
        value={draft}
        disabled={disabled}
        aria-label={field.name}
        aria-invalid={error ? true : undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          }
        }}
      />
      <MutationError error={error} size="xs" />
    </div>
  );
}

/**
 * Edits one custom field value by type: text `Input`, number `Input type=number`, date `Input type=date`, choice
 * `Select` (+ "None"), multi-choice `MultiSelect`, boolean `Toggle` (Yes / No). A "Clear" button unsets a non-required
 * field that has a value. Each commit calls `onChange` once with the option ids / typed value (null = cleared); the
 * server enforces required fields (a 409 shows through the caller's `MutationError`).
 */
export function FieldValueEditor(props: FieldValueEditorProps) {
  const { field, value, onChange, disabled, id, className } = props;
  const clear =
    !field.required && !isEmptyValue(value) ? (
      <Button variant="link" disabled={disabled} aria-label={`Clear ${field.name}`} onClick={() => onChange(null)}>
        Clear
      </Button>
    ) : null;

  let control;
  if (field.type === 'text' || field.type === 'number' || field.type === 'date') {
    // Remount on an outside change (another tab, a cleared value) so the draft follows it.
    control = <TypedInput key={toDraft(value)} {...props} className="w-full" />;
  } else if (field.type === 'choice') {
    control = (
      <Select
        id={id}
        aria-label={field.name}
        size="sm"
        className="max-w-[14rem]"
        value={typeof value === 'string' ? value : ''}
        disabled={disabled}
        options={[{ value: '', label: 'None' }, ...field.options.map((o) => ({ value: o.id, label: o.name }))]}
        onValueChange={(v) => onChange(v === '' ? null : v)}
      />
    );
  } else if (isChoiceFieldType(field.type)) {
    control = (
      <MultiSelect
        id={id}
        aria-label={field.name}
        size="sm"
        className="w-auto max-w-[14rem]"
        options={field.options.map((o) => ({ value: o.id, label: o.name, textValue: o.name }))}
        value={Array.isArray(value) ? value : []}
        placeholder="None"
        disabled={disabled}
        onValueChange={(ids) => onChange(ids.length === 0 ? null : ids)}
      />
    );
  } else {
    const on = value === true;
    control = (
      <Toggle
        id={id}
        variant="chip"
        pressed={on}
        disabled={disabled}
        aria-label={field.name}
        onPressedChange={(p) => onChange(p)}
      >
        {on ? 'Yes' : 'No'}
      </Toggle>
    );
  }

  return (
    <div className={cn('flex min-w-0 flex-wrap items-center justify-end gap-2', className)}>
      {control}
      {clear}
    </div>
  );
}
