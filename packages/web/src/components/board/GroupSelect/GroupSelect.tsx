import { BOARD_GROUPS, type BoardGrouping, type CustomField, fieldRef, isGroupableFieldType } from '@awm/shared';
import { Select } from '@/components/ui/Select';

/** The menu's options: the built-in groupings, then `Group: <field name>` per live choice / boolean field (position order). */
export function groupOptions(
  fields: readonly Pick<CustomField, 'id' | 'name' | 'type' | 'position' | 'archivedAt'>[] = [],
  /** Offer `Group: sprint` (the project has sprints, or it is the current grouping). */
  withSprint = false,
) {
  const groupable = fields
    .filter((f) => !f.archivedAt && isGroupableFieldType(f.type))
    .sort((a, b) => a.position - b.position);
  return [
    ...BOARD_GROUPS.filter((g) => g !== 'sprint' || withSprint).map((g) => ({
      value: g as BoardGrouping,
      label: `Group: ${g}`,
    })),
    ...groupable.map((f) => ({ value: fieldRef(f.id) as BoardGrouping, label: `Group: ${f.name}` })),
  ];
}

/**
 * The Board's "Group: …" menu: lays the kanban out as swimlane rows (`?group=`, CONTRACT "Board swimlanes"), by a
 * built-in grouping or a choice / boolean custom field (`field:<fieldId>`).
 */
export function GroupSelect({
  value,
  onChange,
  fields,
  hasSprints = false,
}: {
  value: BoardGrouping;
  onChange: (group: BoardGrouping) => void;
  /** The project's custom fields (the groupable live ones are offered). */
  fields?: readonly CustomField[];
  /** The project has sprints: `Group: sprint` is offered (also whenever it is the current value). */
  hasSprints?: boolean;
}) {
  return (
    <Select
      aria-label="Group"
      variant="button"
      value={value}
      onValueChange={onChange}
      options={groupOptions(fields, hasSprints || value === 'sprint')}
    />
  );
}
