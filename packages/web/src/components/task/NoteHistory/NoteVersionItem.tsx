import type { NoteVersion } from '@awm/shared';
import { useId, useState } from 'react';
import { MarkdownText } from '@/components/common/MarkdownText';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import { isSameAsCurrent, notePreview, replacedByLabel } from '@/lib/notes/noteHistory';

/** One earlier version: who replaced it and when, Show all / Copy / Restore, and its (preview of the) text. */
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
  const { copied, copy } = useCopyFeedback();
  const bodyId = useId();
  const preview = notePreview(version.body);
  const same = isSameAsCurrent(version.body, current);

  return (
    <li className="py-2 text-sm first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 flex-1 text-xs text-muted">
          replaced by <span className="font-medium text-fg-body">{replacedByLabel(version)}</span>{' '}
          <RelativeTime iso={version.createdAt} now={now} />
        </span>
        {preview.truncated && (
          <Button
            variant="subtle"
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? 'Show less' : 'Show all'}
          </Button>
        )}
        <Button variant="subtle" onClick={() => copy(version.body)}>
          Copy
        </Button>
        <Tip content={same ? 'Same as the current notes' : 'Replace the current notes with this version'} wrap={same}>
          <Button variant="subtle" disabled={same || restoring} onClick={() => onRestore(version)}>
            Restore
          </Button>
        </Tip>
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
