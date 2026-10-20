import type { DocumentMeta } from '@awm/shared';
import { useState } from 'react';
import { documentUrl } from '@/api/queries';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Button, buttonVariants } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { formatBytes } from '@/lib/format';
import { cn } from '@/lib/utils';
import { DocumentPreview } from './DocumentPreview';
import { SupersededBadge } from './SupersededBadge';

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
 * Ids of the documents a newer upload of the same name replaced. Names are unique per target (the task or one
 * subtask), so a re-upload to the same target is a new version of one row; the same name attached to another target
 * is a second row, and of those only the newest upload (`updatedAt`, then `version`) is current. The rest are
 * superseded.
 */
export function supersededDocumentIds(
  docs: Pick<DocumentMeta, 'id' | 'name' | 'version' | 'updatedAt'>[],
): Set<string> {
  const newest = new Map<string, (typeof docs)[number]>();
  for (const d of docs) {
    const cur = newest.get(d.name);
    if (!cur || d.updatedAt > cur.updatedAt || (d.updatedAt === cur.updatedAt && d.version > cur.version))
      newest.set(d.name, d);
  }
  return new Set(docs.filter((d) => newest.get(d.name) !== d).map((d) => d.id));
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
  superseded = false,
  onDelete,
}: {
  doc: DocumentMeta;
  /** Title of the subtask the document is attached to. */
  on?: string;
  now: number;
  readOnly: boolean;
  /** A newer upload of the same name is attached elsewhere on the task: muted name with a muted Meta chip. */
  superseded?: boolean;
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
        {/* No opacity on a superseded row: the muted name and chip stay >= 4.5:1 (opacity-70 dropped them to ~3:1). */}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={cn(
                'break-all text-left font-mono text-[13px] hover:underline',
                superseded ? 'text-muted' : 'text-fg',
              )}
              aria-expanded={open}
              aria-controls={previewId}
              onClick={() => setOpen((v) => !v)}
            >
              {doc.name}
            </button>
            <Badge tone="neutral">{documentType(doc.name)}</Badge>
            {superseded && <SupersededBadge tip={`A newer upload of ${doc.name} is attached to this task`} />}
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
          <Button
            variant="link"
            className="text-xs"
            aria-expanded={open}
            aria-controls={previewId}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? 'Hide' : 'Preview'}
          </Button>
          <Tip content={picked === null ? 'Download the Markdown file' : `Download version ${picked}`}>
            <a
              href={documentUrl(doc.id, picked ?? undefined, true)}
              download
              className={buttonVariants({ variant: 'link', className: 'text-xs' })}
            >
              Download
            </a>
          </Tip>
          {!readOnly && (
            <Tip content="Delete the document and its versions">
              <button
                type="button"
                onClick={onDelete}
                className="text-xs text-red-text underline-offset-2 hover:underline"
              >
                Delete
              </button>
            </Tip>
          )}
        </div>
      </div>
      {open && (
        <DocumentPreview
          id={previewId}
          doc={doc}
          version={version}
          now={now}
          onPickVersion={(v) => setPicked(v === doc.version ? null : v)}
        />
      )}
    </li>
  );
}
