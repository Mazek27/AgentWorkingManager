import type { MouseEvent } from 'react';
import { useMarkdownRaw } from '@/hooks/useMarkdownRaw';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/ToggleGroup';

/** The toggle may sit inside a click-to-edit block: switching the view must not start editing. */
const stop = (e: MouseEvent) => e.stopPropagation();

/** Rendered / Raw switch; the choice is global (all Markdown blocks) and remembered in localStorage. */
export function MarkdownToggle({ className }: { className?: string }) {
  const [raw, setRaw] = useMarkdownRaw();
  return (
    <ToggleGroup
      type="single"
      variant="segment"
      aria-label="Notes view"
      value={raw ? 'raw' : 'rendered'}
      onValueChange={(v) => setRaw(v === 'raw')}
      className={className}
    >
      <ToggleGroupItem value="rendered" onClick={stop}>
        Rendered
      </ToggleGroupItem>
      <ToggleGroupItem value="raw" onClick={stop}>
        Raw
      </ToggleGroupItem>
    </ToggleGroup>
  );
}
