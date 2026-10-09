import { useState, type KeyboardEvent } from 'react';
import type { SavedView } from '@awm/shared';
import { Input } from '@/components/ui/Input';
import { cn } from '@/lib/utils';
import { filterViews, moveIndex } from '@/lib/views';

/**
 * Filter box + the views as buttons (ArrowUp / ArrowDown move the highlight, Enter or a click picks). Mounted only
 * while the picker is open, so the filter and the highlight start fresh each time.
 */
export function ViewPickerBody({ views, onPick }: { views: readonly SavedView[]; onPick: (view: SavedView) => void }) {
  const [text, setText] = useState('');
  const [index, setIndex] = useState(0);
  const shown = filterViews(views, text);
  const highlighted = Math.min(index, shown.length - 1);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setIndex(Math.max(0, moveIndex(highlighted, e.key, shown.length)));
    } else if (e.key === 'Enter') {
      const view = shown[highlighted];
      if (view) {
        e.preventDefault();
        onPick(view);
      }
    }
  };

  if (views.length === 0) {
    return <p className="text-sm text-muted">No saved views yet. Set up the filters and use &quot;Save view&quot;.</p>;
  }
  return (
    <div className="space-y-3" onKeyDown={onKeyDown}>
      <Input
        autoFocus
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setIndex(0);
        }}
        placeholder="Find a view"
        aria-label="Find a view"
      />
      {shown.length === 0 ? (
        <p className="text-sm text-muted">No view matches.</p>
      ) : (
        <ul className="flex flex-col gap-0.5" aria-label="Saved views">
          {shown.map((v, i) => (
            <li key={v.id}>
              <button
                type="button"
                data-highlighted={i === highlighted ? 'true' : undefined}
                aria-current={i === highlighted ? 'true' : undefined}
                className={cn(
                  'flex w-full items-center justify-between gap-2 rounded-ctl px-2.5 py-1.5 text-left text-sm text-fg hover:bg-bg',
                  i === highlighted && 'bg-accent-bg font-semibold text-accent-text',
                )}
                onClick={() => onPick(v)}
                onMouseMove={() => setIndex(i)}
              >
                <span className="truncate">{v.name}</span>
                <span className="shrink-0 text-xs font-normal text-muted">
                  {v.tab}
                  {v.isDefault ? ' · default' : ''}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
