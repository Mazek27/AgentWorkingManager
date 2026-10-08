import { useState, type FormEvent } from 'react';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { cn } from '@/lib/utils';

const SM_INPUT_LEADING = 'leading-[calc(1.25/0.875)]';

export interface QuickAddFormProps {
  id: string;
  /** Accessible name of the input (visually hidden label). */
  label: string;
  placeholder: string;
  maxLength: number;
  submitLabel: string;
  pendingLabel: string;
  /** The add mutation (`useMutation()` result): pending state and error. */
  mutation: { isPending: boolean; error: Error | null };
  /** Called with the trimmed, non-blank text; call `clear` on success. */
  onAdd: (text: string, clear: () => void) => void;
  /** `sm`: 13px input (subtask list); `md`: 14px input and a taller button (notes). */
  size?: 'sm' | 'md';
  className?: string;
}

/** One-line "add" form of the task page (Add a subtask, Append a note): input + submit + the mutation error. */
export function QuickAddForm({
  id,
  label,
  placeholder,
  maxLength,
  submitLabel,
  pendingLabel,
  mutation,
  onAdd,
  size = 'sm',
  className,
}: QuickAddFormProps) {
  const [text, setText] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (t) onAdd(t, () => setText(''));
  };
  const md = size === 'md';
  return (
    <form onSubmit={submit} className={className}>
      <div className="flex gap-2">
        <label htmlFor={id} className="sr-only">
          {label}
        </label>
        <Input
          id={id}
          type="text"
          size={md ? 'default' : 'sm'}
          // `sm` drops text-sm and with it the 20px line the 13px input used to keep (1:1 with the old class join).
          className={cn('min-w-0 flex-1', md ? 'px-3 py-[9px]' : SM_INPUT_LEADING)}
          placeholder={placeholder}
          maxLength={maxLength}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <Button type="submit" className={md ? 'px-3.5 py-[9px]' : undefined} disabled={mutation.isPending || !text.trim()}>
          {mutation.isPending ? pendingLabel : submitLabel}
        </Button>
      </div>
      <MutationError error={mutation.error} className="mt-1" />
    </form>
  );
}
