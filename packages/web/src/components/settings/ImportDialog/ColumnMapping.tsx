import { IMPORT_FIELDS, type ImportField, type ImportOptions, type ImportResult, type Status } from '@awm/shared';
import { WarningIcon } from '@/components/common/BadgeIcons';
import { Badge } from '@/components/ui/Badge';
import { Checkbox } from '@/components/ui/Checkbox';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { Label } from '@/components/ui/Label';
import { Select, type SelectOption } from '@/components/ui/Select';
import { IMPORT_PRESET_LABELS, importFieldLabel } from '@/lib/projects/importExport';
import { STATUS_ORDER, statusLabel } from '@/lib/tasks/status';

const IGNORE = '';

function fieldOptions(current: ImportField | null): SelectOption[] {
  const opts: SelectOption[] = [
    { value: IGNORE, label: 'Ignore' },
    ...IMPORT_FIELDS.map((f) => ({ value: f, label: importFieldLabel(f) })),
  ];
  // A custom field (`field:Team`) is not in the base list: keep it selectable while it is the current target.
  if (current && !(IMPORT_FIELDS as readonly string[]).includes(current))
    opts.push({ value: current, label: importFieldLabel(current) });
  return opts;
}

const statusOptions = (defaultLabel: string): SelectOption[] => [
  { value: IGNORE, label: defaultLabel },
  ...STATUS_ORDER.map((s) => ({ value: s, label: statusLabel(s) })),
];

/** Status values of the file (CSV status column or Trello lists) with a status Select each. */
export function StatusValueTable({
  result,
  mapping,
  heading,
  valueHeader,
  onChange,
}: {
  result: ImportResult;
  mapping: Record<string, Status> | undefined;
  heading: string;
  valueHeader: string;
  onChange: (value: string, status: Status | null) => void;
}) {
  const values = result.statusValues ?? [];
  if (values.length === 0) return null;
  return (
    <div className="space-y-1.5">
      <Eyebrow as="span">{heading}</Eyebrow>
      <div className="overflow-x-auto rounded-ctl border border-line">
        <table className="w-full text-left text-[13px]">
          <thead className="bg-bg text-xs text-muted">
            <tr>
              <th className="px-3 py-1.5 font-medium">{valueHeader}</th>
              <th className="px-3 py-1.5 font-medium">Tasks</th>
              <th className="px-3 py-1.5 font-medium">Becomes</th>
            </tr>
          </thead>
          <tbody>
            {values.map((v, i) => (
              <tr key={v.value} className="border-t border-line">
                <td className="max-w-[16rem] truncate px-3 py-1.5">
                  {v.value === '' ? <span className="text-muted">(empty)</span> : v.value}
                </td>
                <td className="px-3 py-1.5 text-muted">{v.count}</td>
                <td className="px-3 py-1.5">
                  <Select
                    aria-label={`Status for ${v.value === '' ? 'empty value' : v.value}`}
                    size="sm"
                    value={mapping?.[v.value] ?? v.mapsTo ?? IGNORE}
                    options={statusOptions(v.mapsTo ? `${statusLabel(v.mapsTo)} (detected)` : 'Default')}
                    onValueChange={(s) => onChange(v.value, s === IGNORE ? null : (s as Status))}
                    id={`import-status-${i}`}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Status values of the file that neither the detection nor the user's choice maps to a status. */
export function unknownStatusValues(result: ImportResult, mapping: Record<string, Status> | undefined): number {
  return (result.statusValues ?? []).filter((v) => !v.mapsTo && !mapping?.[v.value]).length;
}

/** Per-column mapping state: `mapped` (State green), `skip` (Meta neutral), `N unknown values` (Alert amber). */
export function MappingChips({ field, unknown }: { field: ImportField | null; unknown: number }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {field ? (
        <Badge tone="green" semantic dot="green">
          mapped
        </Badge>
      ) : (
        <Badge tone="neutral">skip</Badge>
      )}
      {unknown > 0 && (
        <Badge tone="amber" semantic icon={<WarningIcon />}>
          {`${unknown} unknown ${unknown === 1 ? 'value' : 'values'}`}
        </Badge>
      )}
    </span>
  );
}

/** CSV step: detected preset badge, a column table (header, 3 samples, target Select) and the status values. */
export function ColumnMapping({
  result,
  options,
  onColumn,
  onStatus,
}: {
  result: ImportResult;
  options: ImportOptions;
  onColumn: (index: number, field: ImportField | null) => void;
  onStatus: (value: string, status: Status | null) => void;
}) {
  const columns = result.columns ?? [];
  const preset = result.detected?.preset;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Eyebrow as="span">Columns</Eyebrow>
        {preset && (
          <Badge tone="accent" semantic dot="accent">
            Detected: {IMPORT_PRESET_LABELS[preset]}
          </Badge>
        )}
      </div>
      <div className="overflow-x-auto rounded-ctl border border-line">
        <table className="w-full min-w-[34rem] text-left text-[13px]">
          <thead className="bg-bg text-xs text-muted">
            <tr>
              <th className="px-3 py-1.5 font-medium">Column</th>
              <th className="px-3 py-1.5 font-medium">Samples</th>
              <th className="px-3 py-1.5 font-medium">Import as</th>
              <th className="px-3 py-1.5 font-medium">Mapping</th>
            </tr>
          </thead>
          <tbody>
            {columns.map((c) => (
              <tr key={c.index} className="border-t border-line align-top">
                <td className="max-w-[12rem] truncate px-3 py-1.5 font-medium">
                  {c.header === '' ? `Column ${c.index + 1}` : c.header}
                </td>
                <td className="max-w-[18rem] px-3 py-1.5 text-muted">
                  {c.sample.slice(0, 3).map((s, i) => (
                    <div key={i} className="truncate">
                      {s === '' ? ' ' : s}
                    </div>
                  ))}
                </td>
                <td className="px-3 py-1.5">
                  <Select
                    id={`import-col-${c.index}`}
                    aria-label={`Import column ${c.header || c.index + 1} as`}
                    size="sm"
                    value={c.field ?? IGNORE}
                    options={fieldOptions(c.field)}
                    onValueChange={(f) => onColumn(c.index, f === IGNORE ? null : (f as ImportField))}
                  />
                </td>
                <td className="px-3 py-1.5">
                  <MappingChips
                    field={c.field}
                    unknown={c.field === 'status' ? unknownStatusValues(result, options.statusMap) : 0}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <StatusValueTable
        result={result}
        mapping={options.statusMap}
        heading="Status values"
        valueHeader="In the file"
        onChange={onStatus}
      />
    </div>
  );
}

/** Trello step: list -> status Selects, archived cards and the checklist option. */
export function TrelloOptions({
  result,
  options,
  onChange,
}: {
  result: ImportResult;
  options: ImportOptions;
  onChange: (patch: Partial<ImportOptions>) => void;
}) {
  return (
    <div className="space-y-4">
      <StatusValueTable
        result={result}
        mapping={options.listStatus}
        heading="Lists"
        valueHeader="Trello list"
        onChange={(value, status) => {
          const next = { ...options.listStatus };
          if (status) next[value] = status;
          else delete next[value];
          onChange({ listStatus: next });
        }}
      />
      <div className="flex flex-col gap-2">
        <Label variant="inline">
          <Checkbox
            checked={options.includeClosed ?? false}
            onCheckedChange={(v) => onChange({ includeClosed: v === true })}
            aria-label="Include archived cards and lists"
          />
          Include archived cards and lists
        </Label>
        <div className="flex flex-wrap items-center gap-2 text-[13px] text-muted">
          <span id="import-checklists-label">Checklists become</span>
          <Select
            aria-labelledby="import-checklists-label"
            size="sm"
            value={options.checklists ?? 'auto'}
            options={[
              { value: 'auto', label: 'By name (Acceptance / Criteria checklists → criteria)' },
              { value: 'subtasks', label: 'Subtasks' },
              { value: 'criteria', label: 'Acceptance criteria' },
            ]}
            onValueChange={(v) => onChange({ checklists: v })}
          />
        </div>
      </div>
    </div>
  );
}
