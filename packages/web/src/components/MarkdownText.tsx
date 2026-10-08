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
          ? 'bg-slate-200 font-medium text-slate-900 dark:bg-zinc-700 dark:text-zinc-100'
          : 'text-slate-500 hover:bg-slate-100 dark:text-zinc-400 dark:hover:bg-zinc-800'
      }`}
    >
      {text}
    </button>
  );
  return (
    <span
      role="group"
      aria-label="Notes view"
      className={`inline-flex shrink-0 overflow-hidden rounded border border-slate-200 dark:border-zinc-700 ${className}`}
    >
      {option(!raw, false, 'Rendered')}
      {option(raw, true, 'Raw')}
    </span>
  );
}
