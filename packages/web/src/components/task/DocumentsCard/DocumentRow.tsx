import { useState } from 'react';
import type { DocumentMeta } from '@awm/shared';
import { documentUrl } from '@/api/queries';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Button, buttonVariants } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { formatBytes } from '@/lib/format';
import { DocumentPreview } from './DocumentPreview';

/** `v3 · 12 KB · alice` (author "You" when uploaded without an agent). */
export function documentMetaText(doc: Pick<DocumentMeta, 'version' | 'size' | 'agentName' | 'userName'>): string {
  return `v${doc.version} · ${formatBytes(doc.size)} · ${doc.agentName ?? doc.userName ?? 'You'}`;
}

/** File type of a document name for the Meta chip: the extension (`md`, `pdf`), `md` when there is none. */
export function documentType(name: string): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name);
  return m ? m[1]!.toLowerCase() : 'md';
}

/**
 * One document of the Documents card: the name (toggles the preview), version / size / author / age, the subtask it
 * belongs to, and Preview / Download / Delete. The preview shows the current version, or the one picked in it.
 */
export function DocumentRow({
  doc,
  on,
  now,
  readOnly,
  onDelete,
}: {
  doc: DocumentMeta;
  /** Title of the subtask the document is attached to. */
  on?: string;
  now: number;
  readOnly: boolean;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  // null = follow the current version (a new upload shows up in an open preview).
  const [picked, setPicked] = useState<number | null>(null);
  const version = picked ?? doc.version;
  const previewId = `doc-${doc.id}-preview`;

  return (
    <li>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-[11px]">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="break-all text-left font-mono text-[13px] text-fg hover:underline"
            aria-expanded={open}
            aria-controls={previewId}
            onClick={() => setOpen((v) => !v)}
          >
            {doc.name}
          </button>
          <Badge tone="neutral">{documentType(doc.name)}</Badge>
          <Badge tone="neutral" mono ring>
            v{doc.version} · {formatBytes(doc.size)}
          </Badge>
          </div>
          <p className="text-xs text-muted">
            {doc.agentName ?? doc.userName ?? 'You'} · <RelativeTime iso={doc.updatedAt} now={now} />
            {on ? ` · on "${on}"` : ''}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <Button variant="link" className="text-xs" aria-expanded={open} aria-controls={previewId} onClick={() => setOpen((v) => !v)}>
            {open ? 'Hide' : 'Preview'}
          </Button>
          <Tip content={picked === null ? 'Download the Markdown file' : `Download version ${picked}`}>
            <a href={documentUrl(doc.id, picked ?? undefined, true)} download className={buttonVariants({ variant: 'link', className: 'text-xs' })}>
              Download
            </a>
          </Tip>
          {!readOnly && (
            <Tip content="Delete the document and its versions">
              <button type="button" onClick={onDelete} className="text-xs text-red-text underline-offset-2 hover:underline">
                Delete
              </button>
            </Tip>
          )}
        </div>
      </div>
      {open && <DocumentPreview id={previewId} doc={doc} version={version} now={now} onPickVersion={(v) => setPicked(v === doc.version ? null : v)} />}
    </li>
  );
}
