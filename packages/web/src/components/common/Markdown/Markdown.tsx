import { useMemo } from 'react';
import type { MentionRef } from '@awm/shared';
import ReactMarkdown from 'react-markdown';
import type { Components, Options } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { mentionSpans } from '@/lib/comments/mentions';
import { remarkMentions } from '@/lib/comments/remarkMentions';
import { safeUrl } from '@/lib/notes/markdown';
import { CopyableLink } from './CopyableLink';

type PluggableList = NonNullable<Options['remarkPlugins']>;
const remarkPlugins: PluggableList = [remarkGfm, remarkBreaks];

const components: Components = {
  // Links open in a new tab and carry a copy button. `href` is already filtered by `safeUrl` (a rejected one arrives
  // as undefined/empty).
  a: ({ href, children }) => (href ? <CopyableLink href={href}>{children}</CopyableLink> : <span>{children}</span>),
  // Images are never loaded (no tracking pixels / mixed content on a LAN tool): the alt text is shown instead.
  img: ({ alt }) => <span className="italic text-muted">{alt ? `[image: ${alt}]` : '[image]'}</span>,
  p: ({ children }) => <p className="my-1.5 break-words first:mt-0 last:mb-0">{children}</p>,
  // Headings are clamped so a `# Title` in a note does not dwarf the page title; rendered as h4 to keep the page outline.
  h1: ({ children }) => <h4 className="mb-1 mt-3 break-words text-base font-semibold first:mt-0">{children}</h4>,
  h2: ({ children }) => <h4 className="mb-1 mt-3 break-words text-base font-semibold first:mt-0">{children}</h4>,
  h3: ({ children }) => <h4 className="mb-1 mt-2 break-words text-sm font-semibold first:mt-0">{children}</h4>,
  h4: ({ children }) => <h4 className="mb-1 mt-2 break-words text-sm font-semibold first:mt-0">{children}</h4>,
  h5: ({ children }) => <h4 className="mb-1 mt-2 break-words text-sm font-semibold first:mt-0">{children}</h4>,
  h6: ({ children }) => <h4 className="mb-1 mt-2 break-words text-sm font-semibold first:mt-0">{children}</h4>,
  ul: ({ children }) => <ul className="my-1.5 list-disc space-y-0.5 pl-5">{children}</ul>,
  ol: ({ children }) => <ol className="my-1.5 list-decimal space-y-0.5 pl-5">{children}</ol>,
  li: ({ children }) => <li className="break-words">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-1.5 border-l-2 border-line-input pl-3 text-muted">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-3 border-line" />,
  pre: ({ children }) => (
    <pre className="my-1.5 overflow-x-auto rounded-ctl bg-chip p-2 font-mono text-xs [&>code]:bg-transparent [&>code]:p-0">
      {children}
    </pre>
  ),
  code: ({ children, className }) => (
    <code className={`rounded bg-chip px-1 py-0.5 font-mono text-[0.9em] ${className ?? ''}`}>
      {children}
    </code>
  ),
  table: ({ children }) => (
    <div className="my-1.5 overflow-x-auto">
      <table className="border-collapse text-left text-xs">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border border-line-input px-2 py-1 font-semibold">{children}</th>
  ),
  td: ({ children }) => <td className="border border-line-input px-2 py-1">{children}</td>,
  // GFM task lists: read-only checkboxes (editing happens in the raw text).
  input: ({ checked }) => <input type="checkbox" checked={!!checked} disabled readOnly className="mr-1.5 align-middle" />,
};

/**
 * Safe Markdown (GFM) renderer: React elements only, raw HTML skipped, `safeUrl` link allowlist, images shown as
 * alt text. `mentions` highlights their `@name` in the text. Single newlines stay line breaks (remark-breaks), matching how notes looked as plain text.
 */
export function Markdown({ source, className = '', mentions }: { source: string; className?: string; mentions?: readonly MentionRef[] }) {
  const plugins = useMemo<PluggableList>(() => {
    const spans = mentions?.length ? mentionSpans(source, mentions) : [];
    return spans.length ? [...remarkPlugins, [remarkMentions, spans]] : remarkPlugins;
  }, [source, mentions]);
  return (
    <div className={`min-w-0 break-words ${className}`}>
      <ReactMarkdown
        remarkPlugins={plugins}
        skipHtml
        urlTransform={(url) => safeUrl(url) ?? ''}
        components={components}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
}
