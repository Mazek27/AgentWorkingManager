import type { ImportOptions } from '@awm/shared';
import { Checkbox } from '@/components/ui/Checkbox';
import { Label } from '@/components/ui/Label';

/** The two board-migration options of an import (`ImportOptions`). */
export type MigrationOptionValues = Pick<ImportOptions, 'preserveTimestamps' | 'mapAssignees'>;

/** Just the migration options of `options`, so they survive a reset of the other options (new file / file type). */
export function migrationOptions(o: ImportOptions): MigrationOptionValues {
  const out: MigrationOptionValues = {};
  if (o.preserveTimestamps !== undefined) out.preserveTimestamps = o.preserveTimestamps;
  if (o.mapAssignees !== undefined) out.mapAssignees = o.mapAssignees;
  return out;
}

/**
 * "Keep original dates" (`preserveTimestamps`) and "Assign by agent name" (`mapAssignees`): the options of a migration
 * between boards, used by the import dialog and the "Import from another AWM" card.
 */
export function MigrationOptions({
  value,
  onChange,
}: {
  value: MigrationOptionValues;
  onChange: (patch: MigrationOptionValues) => void;
}) {
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        <Label variant="inline">
          <Checkbox
            checked={value.preserveTimestamps ?? false}
            onCheckedChange={(v) => onChange({ preserveTimestamps: v === true })}
            aria-label="Keep original dates"
          />
          Keep original dates
        </Label>
        <Label variant="inline">
          <Checkbox
            checked={value.mapAssignees ?? false}
            onCheckedChange={(v) => onChange({ mapAssignees: v === true })}
            aria-label="Assign by agent name"
          />
          Assign by agent name
        </Label>
      </div>
      <p className="text-xs text-muted">
        Original dates keep the creation and completion times of the source (Metrics and the changelog stay true).
        Assign by agent name gives open tasks to the agent of this project with the same name as on the source.
      </p>
    </div>
  );
}
