import type { ReactNode } from 'react';
import { FormField } from '@/components/common/FormField';
import { Input } from '@/components/ui/Input';
import { errorMessage, isConflict } from '@/lib/common/errors';

/**
 * Required, auto-focused name input of a named entity (milestone, template) with the server's 409 ("name taken")
 * shown inline under it. Other errors are left to the form (`NamedEntityForm`).
 */
export function NameField({
  id,
  value,
  onChange,
  maxLength,
  placeholder,
  error,
  label = 'Name',
  autoFocus = true,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  maxLength: number;
  placeholder?: string;
  /** The save mutation's error; only a 409 is shown here. */
  error: unknown;
  label?: ReactNode;
  autoFocus?: boolean;
}) {
  const conflict = isConflict(error) ? errorMessage(error) : undefined;
  return (
    <FormField id={id} label={label} error={conflict}>
      <Input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoFocus={autoFocus}
        required
        maxLength={maxLength}
        placeholder={placeholder}
        aria-invalid={conflict ? true : undefined}
        aria-describedby={conflict ? `${id}-error` : undefined}
      />
    </FormField>
  );
}
