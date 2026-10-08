import { useEffect, useId, useState } from 'react';
import type { NoteVersion } from '@awm/shared';
import { MarkdownText } from '@/components/common/MarkdownText';
import { copyText } from '@/lib/clipboard';
import { timeAgo } from '@/lib/format';
import { isSameAsCurrent, notePreview, replacedByLabel } from '@/lib/noteHistory';
import { smallBtn } from './smallBtn';

export function NoteVersionItem({
  version,
  now,
  current,
  restoring,
  onRestore,
}: {
  version: NoteVersion;
  now: number;
  current: string | null;
  restoring: boolean;
  onRestore: (version: NoteVersion) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null);
  const bodyId = useId();
  const preview = notePreview(version.body);
  const same = isSameAsCurrent(version.body, current);

  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(id);
  }, [copied]);

  return (
    <li className="py-2 text-sm first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 flex-1 text-xs text-muted">
          replaced by <span className="font-medium text-fg-body">{replacedByLabel(version)}</span>{' '}
          <time dateTime={version.createdAt} title={new Date(version.createdAt).toLocaleString()}>
            {timeAgo(version.createdAt, now)}
          </time>
        </span>
        {preview.truncated && (
          <button
            type="button"
            className={smallBtn}
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? 'Show less' : 'Show all'}
          </button>
        )}
        <button
          type="button"
          className={smallBtn}
          onClick={() => void copyText(version.body).then((ok) => setCopied(ok ? 'ok' : 'failed'))}
        >
          Copy
        </button>
        <button
          type="button"
          className={smallBtn}
          disabled={same || restoring}
          title={same ? 'Same as the current notes' : 'Replace the current notes with this version'}
          onClick={() => onRestore(version)}
        >
          Restore
        </button>
        <span aria-live="polite" className="text-xs text-muted">
          {copied === 'ok' ? 'Copied' : copied === 'failed' ? 'Copy failed' : ''}
        </span>
      </div>
      <div id={bodyId} className="mt-1 text-fg-body">
        {expanded || !preview.truncated ? (
          <MarkdownText source={version.body.trim()} />
        ) : (
          <p className="whitespace-pre-wrap break-words text-muted">{preview.text}</p>
        )}
      </div>
    </li>
  );
}
