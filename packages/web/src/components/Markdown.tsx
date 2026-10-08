import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { safeUrl } from '../lib/markdown';

const remarkPlugins = [remarkGfm, remarkBreaks];

const components: Components = {
  // Links open in a new tab. `href` is already filtered by `safeUrl` (a rejected one arrives as undefined/empty).
  a: ({ href, children }) =>
    href ? (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer nofollow"
        // The block may sit inside a click-to-edit element: following a link must not start editing.
        onClick={(e) => e.stopPropagation()}
        className="text-blue-600 underline hover:text-blue-800 dark:text-blue-400 dark:hover:text-blue-300"
      >
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  // Images are never loaded (no tracking pixels / mixed content on a LAN tool): the alt text is shown instead.
  img: ({ alt }) => <span className="italic text-slate-500 dark:text-zinc-400">{alt ? `[image: ${alt}]` : '[image]'}</span>,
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
    <blockquote className="my-1.5 border-l-2 border-slate-300 pl-3 text-slate-600 dark:border-zinc-600 dark:text-zinc-400">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-3 border-slate-200 dark:border-zinc-700" />,
  pre: ({ children }) => (
    <pre className="my-1.5 overflow-x-auto rounded bg-slate-100 p-2 font-mono text-xs dark:bg-zinc-800 [&>code]:bg-transparent [&>code]:p-0">
      {children}
    </pre>
  ),
  code: ({ children, className }) => (
    <code className={`rounded bg-slate-100 px-1 py-0.5 font-mono text-[0.9em] dark:bg-zinc-800 ${className ?? ''}`}>
      {children}
    </code>
  ),
  table: ({ children }) => (
    <div className="my-1.5 overflow-x-auto">
      <table className="border-collapse text-left text-xs">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border border-slate-300 px-2 py-1 font-semibold dark:border-zinc-600">{children}</th>
  ),
  td: ({ children }) => <td className="border border-slate-300 px-2 py-1 dark:border-zinc-600">{children}</td>,
  // GFM task lists: read-only checkboxes (editing happens in the raw text).
  input: ({ checked }) => <input type="checkbox" checked={!!checked} disabled readOnly className="mr-1.5 align-middle" />,
};

/**
 * Safe Markdown (GFM) renderer: React elements only, raw HTML skipped, `safeUrl` link allowlist, images shown as
 * alt text. Single newlines stay line breaks (remark-breaks), matching how notes looked as plain text.
 */
export function Markdown({ source, className = '' }: { source: string; className?: string }) {
  return (
    <div className={`min-w-0 break-words ${className}`}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        skipHtml
        urlTransform={(url) => safeUrl(url) ?? ''}
        components={components}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
}
