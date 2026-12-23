import type { TemplateParam } from '@awm/shared';
import { FormField } from '@/components/common/FormField';
import { Input } from '@/components/ui/Input';

/**
 * The "Run playbook" section of the New task form: one input per template parameter (label = name, description as
 * help, default prefilled by the caller, required marked). Inline rather than a nested dialog: the form already is one.
 */
export function TemplateParamFields({
  params,
  values,
  onChange,
}: {
  params: TemplateParam[];
  values: Record<string, string>;
  onChange: (values: Record<string, string>) => void;
}) {
  return (
    <fieldset
      className="min-w-0 space-y-3 break-words rounded-md border border-line-input p-3"
      data-testid="run-playbook"
    >
      <legend className="px-1 text-xs font-medium">Run playbook</legend>
      {params.map((p) => (
        <FormField
          key={p.name}
          id={`t-param-${p.name}`}
          label={
            <>
              <span className="font-mono">{p.name}</span>
              {p.required ? (
                <span aria-label="required" className="ml-0.5 text-red-text">
                  *
                </span>
              ) : (
                ' (optional)'
              )}
            </>
          }
          hint={p.description ?? undefined}
        >
          <Input
            id={`t-param-${p.name}`}
            value={values[p.name] ?? ''}
            maxLength={2000}
            onChange={(e) => onChange({ ...values, [p.name]: e.target.value })}
          />
        </FormField>
      ))}
    </fieldset>
  );
}
