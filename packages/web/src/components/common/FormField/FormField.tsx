import type { ReactNode } from 'react';
import { Label, type LabelVariant } from '@/components/ui/Label';
import { cn } from '@/lib/utils';

/**
 * Label + control + hint / error. `labelVariant="default"`: the muted 12px label above the control (`mb-1`), hint
 * and error as `mt-1` lines (the dialog forms). `"strong"`: GeneralSection's field (12px / 600 label, `gap-1`
 * column). The error has `id="<id>-error"`: point the control's `aria-describedby` at it.
 */
export function FormField({
  id,
  label,
  hint,
  error,
  labelVariant = 'default',
  className,
  children,
}: {
  id: string;
  label: ReactNode;
  hint?: ReactNode;
  error?: string;
  labelVariant?: Extract<LabelVariant, 'default' | 'strong'>;
  className?: string;
  children: ReactNode;
}) {
  const strong = labelVariant === 'strong';
  const line = strong ? 'text-xs' : 'mt-1 text-xs';
  const Note = strong ? 'span' : 'p';
  return (
    <div className={cn(strong && 'flex flex-col gap-1', className) || undefined}>
      <Label htmlFor={id} variant={labelVariant}>
        {label}
      </Label>
      {children}
      {hint && !error && <Note className={cn(line, 'text-muted')}>{hint}</Note>}
      {error && (
        <Note id={`${id}-error`} role="alert" className={cn(line, 'text-red-text')}>
          {error}
        </Note>
      )}
    </div>
  );
}
