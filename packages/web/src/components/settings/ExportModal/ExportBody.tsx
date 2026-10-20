import { useState } from 'react';
import { useChangelogMarkdown } from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { Loading } from '@/components/common/Loading';
import { MarkdownText } from '@/components/common/MarkdownText';
import { MarkdownToggle } from '@/components/common/MarkdownToggle';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { Input } from '@/components/ui/Input';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import {
  type ChangelogParams,
  changelogFileName,
  EMPTY_CHANGELOG_PARAMS,
  isChangelogRangeInvalid,
} from '@/lib/activity/changelog';
import { copyText } from '@/lib/browser/clipboard';
import { download } from '@/lib/browser/download';
import { cn } from '@/lib/utils';

/** The export dialog's body: date range, Markdown preview, Copy and Download. */
export function ExportBody({ projectId, projectName }: { projectId: string; projectName: string }) {
  const [params, setParams] = useState<ChangelogParams>(EMPTY_CHANGELOG_PARAMS);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const invalid = isChangelogRangeInvalid(params);
  // Typing a date fires a change per keystroke in some browsers; fetch once it settles.
  const settled = useDebouncedValue(params, 250);
  const changelog = useChangelogMarkdown(projectId, settled, !isChangelogRangeInvalid(settled));
  const text = invalid ? undefined : changelog.data;

  const set = (patch: Partial<ChangelogParams>) => {
    setCopyState('idle');
    setParams((p) => ({ ...p, ...patch }));
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <FormField id="export-since" label="Since">
          <Input
            id="export-since"
            type="date"
            value={params.since}
            max={params.until || undefined}
            onChange={(e) => set({ since: e.target.value })}
          />
        </FormField>
        <FormField id="export-until" label="Until">
          <Input
            id="export-until"
            type="date"
            value={params.until}
            min={params.since || undefined}
            onChange={(e) => set({ until: e.target.value })}
          />
        </FormField>
        <label className="flex items-center gap-2 pb-1.5 text-sm">
          <input
            type="checkbox"
            checked={params.includeSubtasks}
            onChange={(e) => set({ includeSubtasks: e.target.checked })}
          />
          Include done subtasks
        </label>
      </div>
      <p className="text-xs text-muted">
        Done tasks (archived ones included) by completion day, UTC; both dates inclusive and optional. Summary = the
        task&apos;s handoff, else its last note.
      </p>

      <div className="flex items-center justify-between gap-2">
        <Eyebrow as="span">Preview</Eyebrow>
        <MarkdownToggle />
      </div>
      <div
        className={cn(
          'max-h-[50vh] overflow-auto rounded-ctl border border-line p-3',
          changelog.isPlaceholderData && 'opacity-60',
        )}
        aria-busy={changelog.isFetching}
      >
        {invalid && <p className="text-sm text-red-text">Since must not be after Until.</p>}
        {!invalid && changelog.isPending && <Loading />}
        {!invalid && <MutationError error={changelog.error} />}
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
          onClick={() => text !== undefined && download(text, changelogFileName(projectName))}
        >
          Download .md
        </Button>
      </div>
    </div>
  );
}
