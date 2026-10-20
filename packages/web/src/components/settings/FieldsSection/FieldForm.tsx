import type { CreateFieldInput, CustomFieldWithCount, FieldType, LabelColor, UpdateFieldInput } from '@awm/shared';
import { FIELD_TYPES, isChoiceFieldType } from '@awm/shared';
import { useRef, useState } from 'react';
import { useCreateField, useUpdateField } from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { NamedEntityForm } from '@/components/common/NamedEntityForm';
import { NameField } from '@/components/common/NameField';
import { labelVariants } from '@/components/ui/Label';
import { Select } from '@/components/ui/Select';
import { Toggle } from '@/components/ui/Toggle';
import { FieldOptionsEditor, nextOptionColor, type OptionDraft } from './FieldOptionsEditor';
import { FIELD_FLAGS, FIELD_TYPE_LABELS } from './fieldTypes';

export interface FieldFormProps {
  projectId: string;
  /** null = create. */
  field: CustomFieldWithCount | null;
  onDone: () => void;
}

const TYPE_OPTIONS = FIELD_TYPES.map((t) => ({ value: t, label: FIELD_TYPE_LABELS[t] }));

/**
 * Create / edit form of a custom field (Settings, Custom fields section): name (409 on a taken name shown inline),
 * type (fixed once created), the On card / In list / Filterable / Required flags and, for choice types, the options.
 * Deleting is a row action (archived fields only), so the form has no Delete.
 */
export function FieldForm({ projectId, field, onDone }: FieldFormProps) {
  const create = useCreateField(projectId);
  const update = useUpdateField();
  const seq = useRef(0);
  const makeDraft = (color: LabelColor): OptionDraft => ({ key: `n${seq.current++}`, name: '', color });
  const [name, setName] = useState(field?.name ?? '');
  const [type, setType] = useState<FieldType>(field?.type ?? 'text');
  const [flags, setFlags] = useState({
    onCard: field?.onCard ?? false,
    inList: field?.inList ?? false,
    filterable: field?.filterable ?? false,
    required: field?.required ?? false,
  });
  const [options, setOptions] = useState<OptionDraft[]>(() =>
    field && isChoiceFieldType(field.type)
      ? field.options.map((o) => ({ key: o.id, id: o.id, name: o.name, color: o.color }))
      : [],
  );
  const choice = isChoiceFieldType(type);
  const error = create.error ?? update.error;

  const named = options.map((o) => ({ ...o, name: o.name.trim() })).filter((o) => o.name !== '');
  const canSubmit = name.trim() !== '' && (!choice || named.length > 0);

  const pickType = (t: FieldType) => {
    setType(t);
    // A choice field needs at least one option: start with an empty row.
    if (isChoiceFieldType(t) && options.length === 0) setOptions([makeDraft(nextOptionColor([]))]);
  };

  const submit = () => {
    const n = name.trim();
    if (field) {
      const patch: UpdateFieldInput = { name: n, ...flags };
      if (choice) patch.options = named.map((o) => ({ ...(o.id ? { id: o.id } : {}), name: o.name, color: o.color }));
      update.mutate({ id: field.id, projectId, patch }, { onSuccess: onDone });
      return;
    }
    const base = { name: n, ...flags };
    const input: CreateFieldInput = choice
      ? {
          ...base,
          type: type as 'choice' | 'multi_choice',
          options: named.map((o) => ({ name: o.name, color: o.color })),
        }
      : { ...base, type: type as 'text' | 'number' | 'date' | 'boolean' };
    create.mutate(input, { onSuccess: onDone });
  };

  return (
    <NamedEntityForm
      onSubmit={submit}
      submitLabel={field ? 'Save' : 'Create field'}
      canSubmit={canSubmit}
      pending={create.isPending || update.isPending}
      error={error}
      onBack={onDone}
    >
      <NameField id="field-name" value={name} onChange={setName} maxLength={40} placeholder="Customer" error={error} />
      <FormField
        id="field-type"
        label="Type"
        hint={field ? 'The type cannot change; create a new field instead.' : undefined}
      >
        <Select
          id="field-type"
          value={type}
          onValueChange={pickType}
          options={TYPE_OPTIONS}
          disabled={field !== null}
        />
      </FormField>
      <div role="group" aria-labelledby="field-flags-heading">
        <p id="field-flags-heading" className={labelVariants()}>
          Show and require
        </p>
        <div className="flex flex-wrap gap-2">
          {FIELD_FLAGS.map((f) => (
            <Toggle
              key={f.key}
              variant="chip"
              pressed={flags[f.key]}
              onPressedChange={(v) => setFlags((s) => ({ ...s, [f.key]: v }))}
            >
              {f.formLabel}
            </Toggle>
          ))}
        </div>
      </div>
      {choice && (
        <div role="group" aria-labelledby="field-options-heading">
          <p id="field-options-heading" className={labelVariants()}>
            Options
          </p>
          <FieldOptionsEditor
            options={options}
            onChange={setOptions}
            optionCounts={field?.optionCounts}
            makeDraft={makeDraft}
          />
        </div>
      )}
    </NamedEntityForm>
  );
}
