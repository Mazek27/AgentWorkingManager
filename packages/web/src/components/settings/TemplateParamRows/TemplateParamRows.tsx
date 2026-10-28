import { MAX_TEMPLATE_PARAMS } from '@awm/shared';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox';
import { Input } from '@/components/ui/Input';
import type { ParamRow } from '@/lib/tasks/templateParams';

/** Editable parameter rows of the template form: name, description, default, required; "Add parameter" up to the max. */
export function TemplateParamRows({
  id,
  rows,
  onChange,
}: {
  id: string;
  rows: ParamRow[];
  onChange: (rows: ParamRow[]) => void;
}) {
  const set = (i: number, patch: Partial<ParamRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div id={id} className="flex flex-col gap-1.5">
      {rows.map((row, i) => (
        <div key={i} className="flex flex-wrap items-center gap-1.5">
          <Input
            aria-label={`Parameter ${i + 1} name`}
            value={row.name}
            maxLength={40}
            placeholder="name"
            className="w-32 shrink-0 font-mono"
            onChange={(e) => set(i, { name: e.target.value })}
          />
          <Input
            aria-label={`Parameter ${i + 1} description`}
            value={row.description}
            maxLength={500}
            placeholder="Description"
            className="min-w-0 flex-1 basis-40"
            onChange={(e) => set(i, { description: e.target.value })}
          />
          <Input
            aria-label={`Parameter ${i + 1} default`}
            value={row.default}
            maxLength={2000}
            placeholder="Default"
            className="w-32 shrink-0"
            onChange={(e) => set(i, { default: e.target.value })}
          />
          <label className="flex shrink-0 items-center gap-1 text-xs text-muted">
            <Checkbox
              aria-label={`Parameter ${i + 1} required`}
              checked={row.required}
              onCheckedChange={(v) => set(i, { required: v === true })}
            />
            Required
          </label>
          <Button
            type="button"
            variant="subtle"
            aria-label={`Remove parameter ${i + 1}`}
            onClick={() => onChange(rows.filter((_, j) => j !== i))}
          >
            Remove
          </Button>
        </div>
      ))}
      <div>
        <Button
          type="button"
          size="xs"
          disabled={rows.length >= MAX_TEMPLATE_PARAMS}
          onClick={() => onChange([...rows, { name: '', description: '', default: '', required: false }])}
        >
          Add parameter
        </Button>
      </div>
    </div>
  );
}
