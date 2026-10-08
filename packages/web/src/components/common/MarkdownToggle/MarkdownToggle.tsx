import { useMarkdownRaw } from '@/hooks/useMarkdownRaw';

/** Rendered / Raw switch; the choice is global (all Markdown blocks) and remembered in localStorage. */
export function MarkdownToggle({ className = '' }: { className?: string }) {
  const [raw, setRaw] = useMarkdownRaw();
  const option = (active: boolean, value: boolean, text: string) => (
    <button
      type="button"
      aria-pressed={active}
      onClick={(e) => {
        e.stopPropagation();
        setRaw(value);
      }}
      className={`px-1.5 py-0.5 text-xs ${
        active
          ? 'bg-surface-muted font-medium text-fg'
          : 'text-muted hover:bg-chip'
      }`}
    >
      {text}
    </button>
  );
  return (
    <span
      role="group"
      aria-label="Notes view"
      className={`inline-flex shrink-0 overflow-hidden rounded border border-line ${className}`}
    >
      {option(!raw, false, 'Rendered')}
      {option(raw, true, 'Raw')}
    </span>
  );
}
