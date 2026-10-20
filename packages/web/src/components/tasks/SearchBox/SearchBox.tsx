import { TASK_FILTER_Q_MAX } from '@awm/shared';
import { useEffect, useRef, useState } from 'react';
import { Input } from '@/components/ui/Input';
import { Keycap } from '@/components/ui/Keycap';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { type FilterChange, TASK_SEARCH_ID } from '@/lib/tasks/taskFilters';
import { cn } from '@/lib/utils';

/**
 * Search box (filter-bar input, `padding 7px 10px; 13px`, spec 1.5): local text, written to the URL 250 ms after
 * the last keystroke (replace, not push). `className` is merged onto the wrapper (default: grows from 200px in the
 * filter row; the board passes a fixed width).
 */
export function SearchBox({
  value,
  onChange,
  className = 'min-w-0 flex-[1_1_200px]',
  placeholder = 'Search tasks',
}: {
  value: string;
  onChange: FilterChange;
  className?: string;
  placeholder?: string;
}) {
  const [text, setText] = useState(value);
  const [synced, setSynced] = useState(value);
  // The URL changed from elsewhere (Clear, Back/Forward): show it (keeps a trailing space being typed).
  if (value !== synced) {
    setSynced(value);
    if (value.trim() !== text.trim()) setText(value);
  }
  const debounced = useDebouncedValue(text, 250);
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  useEffect(() => {
    // Only on a new debounced value, so Back/Forward is never overwritten by stale typing.
    if (debounced.trim() !== latest.current.value.trim()) latest.current.onChange({ q: debounced }, { replace: true });
  }, [debounced]);

  return (
    <div className={cn('relative', className)}>
      <Input
        size="sm"
        id={TASK_SEARCH_ID}
        type="search"
        aria-label="Search tasks"
        placeholder={placeholder}
        className="pr-9"
        maxLength={TASK_FILTER_Q_MAX}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          e.preventDefault();
          // First Esc clears the text, the next one leaves the box.
          if (text) {
            setText('');
            onChange({ q: '' }, { replace: true });
          } else e.currentTarget.blur();
        }}
      />
      <Keycap className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2">/</Keycap>
    </div>
  );
}
