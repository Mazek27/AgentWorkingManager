import { useEffect, useRef, useState } from 'react';
import { TASK_FILTER_Q_MAX } from '@awm/shared';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { TASK_SEARCH_ID, type FilterChange } from '@/lib/taskFilters';
import { Input } from '@/components/ui/Input';
import { cn } from '@/lib/utils';
import { FILTER_INPUT_LEADING } from '@/components/tasks/filterBar';

/**
 * Search box (filter-bar input, `padding 7px 10px; 13px`, spec 1.5): local text, written to the URL 250 ms after
 * the last keystroke (replace, not push). `className` is merged onto the input (default: grows from 200px in the
 * filter row; the board passes a fixed width).
 */
export function SearchBox({
  value,
  onChange,
  className = 'min-w-0 flex-[1_1_200px]',
  placeholder = 'Search tasks  /',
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
    <Input
      size="sm"
      inline
      id={TASK_SEARCH_ID}
      type="search"
      aria-label="Search tasks"
      placeholder={placeholder}
      className={cn(FILTER_INPUT_LEADING, className)}
      maxLength={TASK_FILTER_Q_MAX}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        // First Esc clears the text, the next one leaves the box (so j / k work again).
        if (text) {
          setText('');
          onChange({ q: '' }, { replace: true });
        } else e.currentTarget.blur();
      }}
    />
  );
}
