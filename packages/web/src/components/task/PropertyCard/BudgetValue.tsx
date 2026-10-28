import { useState } from 'react';
import { Input } from '@/components/ui/Input';

/** Parses a typed budget: empty = clear (null), a positive finite number = USD, anything else = undefined (invalid). */
export function parseBudget(text: string): number | null | undefined {
  const t = text.trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Inline editor of a task's budget override in USD: Enter or blur saves when valid and changed; empty clears it. */
export function BudgetInput({
  id,
  value,
  disabled,
  onCommit,
}: {
  id: string;
  value: number | null;
  disabled?: boolean;
  onCommit: (v: number | null) => void;
}) {
  const [text, setText] = useState(value == null ? '' : String(value));
  const parsed = parseBudget(text);
  const commit = () => {
    if (parsed !== undefined && parsed !== value) onCommit(parsed);
  };
  return (
    <Input
      id={id}
      type="number"
      inputMode="decimal"
      size="xs"
      inline
      className="w-24"
      min={0}
      step="any"
      placeholder="USD"
      aria-label="Task budget in USD"
      aria-invalid={parsed === undefined || undefined}
      value={text}
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
          (e.target as HTMLInputElement).blur();
        }
      }}
    />
  );
}
