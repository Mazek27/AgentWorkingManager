import {
  IMPORT_MAX_BYTES_DEFAULT,
  IMPORT_SOURCES,
  type ImportField,
  type ImportOptions,
  type ImportSource,
  type Status,
} from '@awm/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { usePreviewImport, useRunImport } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { MigrationOptions, migrationOptions } from '@/components/settings/MigrationOptions';
import { Button } from '@/components/ui/Button';
import { Select } from '@/components/ui/Select';
import { Tip } from '@/components/ui/Tooltip';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { formatBytes } from '@/lib/format';
import { projectHref } from '@/lib/nav/hrefs';
import { describeCounts, detectSource, IMPORT_SOURCE_LABELS, warningsText } from '@/lib/projects/importExport';
import { ColumnMapping, TrelloOptions } from './ColumnMapping';
import { ImportPreview } from './ImportPreview';

export type ImportStep = 'file' | 'mapping' | 'preview' | 'result';

const STEP_TITLES: Record<ImportStep, string> = {
  file: '1. File',
  mapping: '2. Mapping',
  preview: '3. Preview',
  result: '4. Done',
};

const sourceOptions = IMPORT_SOURCES.map((s) => ({ value: s, label: IMPORT_SOURCE_LABELS[s] }));

/**
 * The import wizard: file -> mapping (CSV columns / Trello lists; skipped for AWM JSON) -> preview -> result. Every
 * mapping or option change re-runs the dry run (debounced 300 ms); Import stays disabled while the preview has errors.
 */
export function ImportBody({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const [file, setFile] = useState<{ name: string; content: string; size: number } | null>(null);
  const [fileError, setFileError] = useState('');
  const [source, setSource] = useState<ImportSource>('csv');
  const [options, setOptions] = useState<ImportOptions>({});
  const [step, setStep] = useState<ImportStep>('file');
  const input = useRef<HTMLInputElement>(null);

  const preview = usePreviewImport(projectId);
  const run = useRunImport(projectId);
  const { mutate: runPreview } = preview;

  const request = useMemo(
    () => (file ? { source, content: file.content, options: { ...options, fileName: file.name } } : null),
    [file, source, options],
  );
  const settled = useDebouncedValue(request, 300);
  useEffect(() => {
    if (settled && step !== 'result') runPreview(settled);
  }, [settled, step, runPreview]);

  const result = preview.data;
  const stale = request !== settled || preview.isPending;
  const patch = (p: Partial<ImportOptions>) => setOptions((o) => ({ ...o, ...p }));
  const hasMapping = source !== 'awm-json';

  const pickFile = async (f: File | undefined) => {
    if (!f) return;
    setFileError('');
    if (IMPORT_MAX_BYTES_DEFAULT > 0 && f.size > IMPORT_MAX_BYTES_DEFAULT) {
      setFileError(`The file is ${formatBytes(f.size)}; the limit is ${formatBytes(IMPORT_MAX_BYTES_DEFAULT)}.`);
      return;
    }
    try {
      const content = await f.text();
      setFile({ name: f.name, content, size: f.size });
      setSource(detectSource(f.name, content));
      setOptions(migrationOptions);
      preview.reset();
    } catch {
      setFileError('Could not read the file.');
    }
  };

  const setColumn = (index: number, field: ImportField | null) =>
    setOptions((o) => {
      const base: Array<ImportField | null> = o.columns ?? result?.columns?.map((c) => c.field) ?? [];
      const next = base.slice();
      next[index] = field;
      return { ...o, columns: next };
    });

  const setStatus = (value: string, status: Status | null) =>
    setOptions((o) => {
      const next = { ...o.statusMap };
      if (status) next[value] = status;
      else delete next[value];
      return { ...o, statusMap: next };
    });

  const doImport = () => {
    if (!request) return;
    run.mutate(request, { onSuccess: () => setStep('result') });
  };

  return (
    <div className="space-y-4">
      <ol className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted" aria-label="Steps">
        {(Object.keys(STEP_TITLES) as ImportStep[]).map((s) => (
          <li
            key={s}
            aria-current={s === step ? 'step' : undefined}
            className={s === step ? 'font-semibold text-fg' : undefined}
          >
            {STEP_TITLES[s]}
          </li>
        ))}
      </ol>

      {step === 'file' && (
        <div className="space-y-3">
          <p className="text-sm text-fg-body">
            Import tasks from an AWM export (JSON), a Trello board export (JSON) or a CSV file (AWM, Jira, Asana, Trello
            or any spreadsheet). You see a preview before anything is written.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <input
              ref={input}
              type="file"
              accept=".csv,.json,.tsv,text/csv,application/json"
              className="sr-only"
              tabIndex={-1}
              aria-label="Import file"
              onChange={(e) => {
                void pickFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <Button onClick={() => input.current?.click()}>{file ? 'Choose another file' : 'Choose file'}</Button>
            {file && (
              <span className="min-w-0 truncate text-sm text-fg-body">
                {file.name} <span className="text-muted">({formatBytes(file.size)})</span>
              </span>
            )}
          </div>
          {fileError && (
            <p role="alert" className="text-sm text-red-text">
              {fileError}
            </p>
          )}
          {file && (
            <div className="flex flex-wrap items-center gap-2 text-[13px] text-muted">
              <span id="import-source-label">File type</span>
              <Select
                aria-labelledby="import-source-label"
                size="sm"
                value={source}
                options={sourceOptions}
                onValueChange={(s) => {
                  setSource(s);
                  setOptions(migrationOptions);
                  preview.reset();
                }}
              />
              <Tip content="Detected from the file; change it if the preview complains">
                <span className="text-xs" aria-label="About the file type">
                  detected automatically
                </span>
              </Tip>
            </div>
          )}
        </div>
      )}

      {(step === 'mapping' || step === 'preview') && !result && !preview.error && <Loading />}
      <MutationError error={step === 'result' ? null : preview.error} />

      {step === 'mapping' && result && source === 'csv' && (
        <ColumnMapping result={result} options={options} onColumn={setColumn} onStatus={setStatus} />
      )}
      {step === 'mapping' && result && source === 'trello' && (
        <TrelloOptions result={result} options={options} onChange={patch} />
      )}
      {step === 'mapping' && result && !result.ok && (
        <p role="alert" className="text-sm text-red-text">
          {result.errors[0]?.message ?? 'The file cannot be imported yet.'}
        </p>
      )}

      {step === 'preview' && <MigrationOptions value={options} onChange={patch} />}
      {step === 'preview' && result && (
        <ImportPreview
          result={result}
          stale={stale}
          skipDuplicateTitles={options.skipDuplicateTitles ?? false}
          onSkipDuplicateTitles={(skip) => patch({ skipDuplicateTitles: skip })}
        />
      )}

      {step === 'result' && run.data && (
        <div className="space-y-2">
          <p className="text-sm">
            Imported <strong>{describeCounts(run.data)}</strong>.
          </p>
          {run.data.warningCount > 0 && <p className="text-[13px] text-muted">{warningsText(run.data.warningCount)}</p>}
        </div>
      )}
      <MutationError error={run.error} detailed />

      <div className="flex flex-wrap justify-end gap-2">
        {step === 'file' && (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              variant="primary"
              disabled={!file || !result || preview.isPending}
              onClick={() => setStep(hasMapping ? 'mapping' : 'preview')}
            >
              Next
            </Button>
          </>
        )}
        {step === 'mapping' && (
          <>
            <Button onClick={() => setStep('file')}>Back</Button>
            <Button variant="primary" disabled={!result || stale} onClick={() => setStep('preview')}>
              Preview
            </Button>
          </>
        )}
        {step === 'preview' && (
          <>
            <Button onClick={() => setStep(hasMapping ? 'mapping' : 'file')}>Back</Button>
            <Button variant="primary" disabled={!result?.ok || stale || run.isPending} onClick={doImport}>
              {run.isPending ? 'Importing...' : result ? `Import ${result.counts.tasks} tasks` : 'Import'}
            </Button>
          </>
        )}
        {step === 'result' && (
          <>
            <Button onClick={onClose}>Close</Button>
            <Button variant="primary" asChild>
              <Link to={projectHref(projectId)} onClick={onClose}>
                Open the board
              </Link>
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
