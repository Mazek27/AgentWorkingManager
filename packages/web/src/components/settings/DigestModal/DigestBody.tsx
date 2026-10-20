import { useState } from 'react';
import { useDigestMarkdown } from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { Loading } from '@/components/common/Loading';
import { MarkdownText } from '@/components/common/MarkdownText';
import { MarkdownToggle } from '@/components/common/MarkdownToggle';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { Input } from '@/components/ui/Input';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { type DigestParams, digestFileName, EMPTY_DIGEST_PARAMS, isDigestRangeInvalid } from '@/lib/activity/digest';
import { copyText } from '@/lib/browser/clipboard';
import { download } from '@/lib/browser/download';
import { cn } from '@/lib/utils';

/** The digest dialog's body: date range (default: the last 7 days), Markdown preview, Copy and Download. */
export function DigestBody({ projectId, projectName }: { projectId: string; projectName: string }) {
  const [params, setParams] = useState<DigestParams>(EMPTY_DIGEST_PARAMS);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const invalid = isDigestRangeInvalid(params);
  // Typing a date fires a change per keystroke in some browsers; fetch once it settles.
  const settled = useDebouncedValue(params, 250);
  const digest = useDigestMarkdown(projectId, settled, !isDigestRangeInvalid(settled));
  const text = invalid ? undefined : digest.data;

  const set = (patch: Partial<DigestParams>) => {
    setCopyState('idle');
    setParams((p) => ({ ...p, ...patch }));
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <FormField id="digest-since" label="Since">
          <Input
            id="digest-since"
            type="date"
            value={params.since}
            max={params.until || undefined}
            onChange={(e) => set({ since: e.target.value })}
          />
        </FormField>
        <FormField id="digest-until" label="Until">
          <Input
            id="digest-until"
            type="date"
            value={params.until}
            min={params.since || undefined}
            onChange={(e) => set({ until: e.target.value })}
          />
        </FormField>
      </div>
      <p className="text-xs text-muted">
        Closed, opened and per-agent activity within the range (UTC days, both inclusive); blocked, open questions,
        orphaned and overdue tasks are the board&apos;s state right now. Without dates: the last 7 days.
      </p>

      <div className="flex items-center justify-between gap-2">
        <Eyebrow as="span">Preview</Eyebrow>
        <MarkdownToggle />
      </div>
      <div
        className={cn(
          'max-h-[50vh] overflow-auto rounded-ctl border border-line p-3',
          digest.isPlaceholderData && 'opacity-60',
        )}
        aria-busy={digest.isFetching}
      >
        {invalid && <p className="text-sm text-red-text">Since must not be after Until.</p>}
        {!invalid && digest.isPending && <Loading />}
        {!invalid && <MutationError error={digest.error} />}
        {text !== undefined && <MarkdownText source={text} className="text-sm" />}
      </div>

      {copyState === 'failed' && (
        <p className="text-xs text-red-text">
          Could not copy (no clipboard access here). Switch the preview to Raw and copy the text by hand.
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          disabled={text === undefined}
          onClick={async () => {
            if (text === undefined) return;
            setCopyState((await copyText(text)) ? 'copied' : 'failed');
          }}
        >
          {copyState === 'copied' ? 'Copied' : 'Copy'}
        </Button>
        <Button
          variant="primary"
          disabled={text === undefined}
          onClick={() => text !== undefined && download(text, digestFileName(projectName))}
        >
          Download .md
        </Button>
      </div>
    </div>
  );
}
