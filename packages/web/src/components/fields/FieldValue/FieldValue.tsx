import type { CustomField, FieldValue as FieldValueData } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { Tip } from '@/components/ui/Tooltip';
import { FIELD_CHIPS_SHOWN, fieldValueText, pickedOptions } from '@/lib/fields/fields';
import { LABEL_COLOR_CLASSES } from '@/lib/tasks/labels';
import { cn } from '@/lib/utils';

/** Text values longer than this are cut by the chip's max width, with the full text as tooltip. */
const TEXT_TIP_CHARS = 20;

/**
 * One field value, read-only: choice / multi-choice options as chips in their colour, a boolean as Yes / No, a
 * date, number or text as a neutral chip (long text truncated, the full text in a tooltip). `withName` adds the
 * field name to the tooltip and the text of text-like chips (cards and rows); nothing for an unset value.
 * Chips only (the caller wraps them).
 */
export function FieldValue({
  field,
  value,
  withName = false,
}: {
  field: CustomField;
  value: FieldValueData | null | undefined;
  withName?: boolean;
}) {
  if (field.type === 'choice' || field.type === 'multi_choice') {
    return (
      <>
        {pickedOptions(field, value).map((o) => (
          <Badge
            key={o.id}
            aria-label={`${field.name}: ${o.name}`}
            tip={`${field.name}: ${o.name}`}
            className={cn(LABEL_COLOR_CLASSES[o.color].chip, 'inline-block max-w-[9rem] truncate')}
          >
            {o.name}
          </Badge>
        ))}
      </>
    );
  }
  const text = fieldValueText(field, value);
  if (!text) return null;
  return (
    <Badge
      tone="neutral"
      aria-label={`${field.name}: ${text}`}
      tip={withName || text.length > TEXT_TIP_CHARS ? `${field.name}: ${text}` : undefined}
      className="inline-block max-w-[12rem] truncate"
    >
      {withName ? `${field.name}: ${text}` : text}
    </Badge>
  );
}

/** Field values on a card / row: at most FIELD_CHIPS_SHOWN fields, then `+N` with the rest in a tooltip. */
export function FieldChips({ items }: { items: ReadonlyArray<{ field: CustomField; value: FieldValueData }> }) {
  if (items.length === 0) return null;
  const rest = items.slice(FIELD_CHIPS_SHOWN);
  return (
    <>
      {items.slice(0, FIELD_CHIPS_SHOWN).map(({ field, value }) => (
        <FieldValue key={field.id} field={field} value={value} withName />
      ))}
      {rest.length > 0 && (
        <Tip content={rest.map(({ field, value }) => `${field.name}: ${fieldValueText(field, value)}`).join(' · ')}>
          <Badge tone="neutral" aria-label={`${rest.length} more fields`}>
            +{rest.length}
          </Badge>
        </Tip>
      )}
    </>
  );
}
