import type { MentionRef } from '@awm/shared';
import { lazy, Suspense } from 'react';
import { useMarkdownRaw } from '@/hooks/useMarkdownRaw';

// The Markdown renderer (react-markdown + remark) is a separate chunk, loaded on first use.
const LazyMarkdown = lazy(() => import('@/components/common/Markdown').then((m) => ({ default: m.Markdown })));

function RawText({ source, className }: { source: string; className: string }) {
  return <div className={`whitespace-pre-wrap break-words ${className}`}>{source}</div>;
}

/** Text of a task / project field shown as Markdown, or as the exact stored source when the Raw view is chosen. */
export function MarkdownText({
  source,
  className = '',
  mentions,
}: {
  source: string;
  className?: string;
  mentions?: readonly MentionRef[];
}) {
  const [raw] = useMarkdownRaw();
  const fallback = <RawText source={source} className={className} />;
  if (raw) return fallback;
  return (
    <Suspense fallback={fallback}>
      <LazyMarkdown source={source} className={className} {...(mentions ? { mentions } : {})} />
    </Suspense>
  );
}
