import { MAX_TEMPLATE_VERIFICATION } from '@awm/shared';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';

/** Editable verification checklist of the template form: one text per row; "Add check" up to the max. */
export function TemplateVerificationRows({
  id,
  items,
  onChange,
}: {
  id: string;
  items: string[];
  onChange: (items: string[]) => void;
}) {
  return (
    <div id={id} className="flex flex-col gap-1.5">
      {items.map((text, i) => (
        <div key={i} className="flex items-center gap-1.5">
          <Input
            aria-label={`Verification ${i + 1}`}
            value={text}
            maxLength={300}
            placeholder="e.g. Tests green on main"
            className="min-w-0 flex-1"
            onChange={(e) => onChange(items.map((t, j) => (j === i ? e.target.value : t)))}
          />
          <Button
            type="button"
            variant="subtle"
            aria-label={`Remove verification ${i + 1}`}
            onClick={() => onChange(items.filter((_, j) => j !== i))}
          >
            Remove
          </Button>
        </div>
      ))}
      <div>
        <Button
          type="button"
          size="xs"
          disabled={items.length >= MAX_TEMPLATE_VERIFICATION}
          onClick={() => onChange([...items, ''])}
        >
          Add check
        </Button>
      </div>
    </div>
  );
}
