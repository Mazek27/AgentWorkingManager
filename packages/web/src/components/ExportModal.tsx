import { useState } from 'react';
import { useChangelogMarkdown } from '../api/queries';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { copyText } from '../lib/clipboard';
import { EMPTY_CHANGELOG_PARAMS, changelogFileName, isChangelogRangeInvalid, type ChangelogParams } from '../lib/changelog';
import { btn, btnPrimary, input, label, mutedText } from '../lib/ui';
import { Loading } from './EmptyState';
import { MarkdownText, MarkdownToggle } from './MarkdownText';
import { Modal } from './Modal';

/** Saves `text` as a file via a temporary object URL. */
function download(text: string, fileName: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function ExportBody({ projectId, projectName }: { projectId: string; projectName: string }) {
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
        <div>
          <label className={label} htmlFor="export-since">
            Since
          </label>
          <input
            id="export-since"
            type="date"
            className={input}
            value={params.since}
            max={params.until || undefined}
            onChange={(e) => set({ since: e.target.value })}
          />
        </div>
        <div>
          <label className={label} htmlFor="export-until">
            Until
          </label>
          <input
            id="export-until"
            type="date"
            className={input}
            value={params.until}
            min={params.since || undefined}
            onChange={(e) => set({ until: e.target.value })}
          />
        </div>
        <label className="flex items-center gap-2 pb-1.5 text-sm">
          <input
            type="checkbox"
            checked={params.includeSubtasks}
            onChange={(e) => set({ includeSubtasks: e.target.checked })}
          />
          Include done subtasks
        </label>
      </div>
      <p className={`text-xs ${mutedText}`}>
        Done tasks (archived ones included) by completion day, UTC; both dates inclusive and optional. Summary = the
        task&apos;s handoff, else its last note.
      </p>

      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-zinc-400">Preview</span>
        <MarkdownToggle />
      </div>
      <div
        className={`max-h-[50vh] overflow-auto rounded-md border border-slate-200 p-3 dark:border-zinc-700 ${changelog.isPlaceholderData ? 'opacity-60' : ''}`}
        aria-busy={changelog.isFetching}
      >
        {invalid && <p className="text-sm text-red-600 dark:text-red-400">Since must not be after Until.</p>}
        {!invalid && changelog.isPending && <Loading />}
        {!invalid && changelog.error && (
          <p className="text-sm text-red-600 dark:text-red-400">{changelog.error.message}</p>
        )}
        {text !== undefined && <MarkdownText source={text} className="text-sm" />}
      </div>

      {copyState === 'failed' && (
        <p className="text-xs text-red-600 dark:text-red-400">
          Could not copy (no clipboard access here). Switch the preview to Raw and copy the text by hand.
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <button
          type="button"
          className={btn}
          disabled={text === undefined}
          onClick={async () => {
            if (text === undefined) return;
            setCopyState((await copyText(text)) ? 'copied' : 'failed');
          }}
        >
          {copyState === 'copied' ? 'Copied' : 'Copy'}
        </button>
        <button
          type="button"
          className={btnPrimary}
          disabled={text === undefined}
          onClick={() => text !== undefined && download(text, changelogFileName(projectName))}
        >
          Download .md
        </button>
      </div>
    </div>
  );
}

/** Changelog export of the project's done tasks: date range, Markdown preview, Copy and Download. */
export function ExportModal({
  projectId,
  projectName,
  open,
  onClose,
}: {
  projectId: string;
  projectName: string;
  open: boolean;
  onClose: () => void;
}) {
  return (
    <Modal open={open} onClose={onClose} title="Export changelog" wide>
      {/* Mounted only while open: inputs reset on reopen and the preview is fetched only then. */}
      {open && <ExportBody projectId={projectId} projectName={projectName} />}
    </Modal>
  );
}
