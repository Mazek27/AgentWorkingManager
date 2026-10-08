import { Suspense, lazy } from 'react';
import { useMarkdownRaw } from '../hooks/useMarkdownRaw';

// The Markdown renderer (react-markdown + remark) is a separate chunk, loaded on first use.
const LazyMarkdown = lazy(() => import('./Markdown').then((m) => ({ default: m.Markdown })));

function RawText({ source, className }: { source: string; className: string }) {
  return <div className={`whitespace-pre-wrap break-words ${className}`}>{source}</div>;
}

/** Text of a task / project field shown as Markdown, or as the exact stored source when the Raw view is chosen. */
export function MarkdownText({ source, className = '' }: { source: string; className?: string }) {
  const [raw] = useMarkdownRaw();
  const fallback = <RawText source={source} className={className} />;
  if (raw) return fallback;
  return (
    <Suspense fallback={fallback}>
      <LazyMarkdown source={source} className={className} />
    </Suspense>
  );
}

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
