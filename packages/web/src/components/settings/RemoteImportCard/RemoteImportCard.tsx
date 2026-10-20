import {
  EXPORT_SCOPES,
  type ExportScope,
  type ImportOptions,
  REMOTE_IMPORT_URL_MAX,
  type RemoteImportResult,
} from '@awm/shared';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import { type RemoteImportVars, usePreviewRemoteImport, useRunRemoteImport } from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { SectionCard } from '@/components/common/SectionCard';
import { ImportPreview } from '@/components/settings/ImportDialog';
import { MigrationOptions } from '@/components/settings/MigrationOptions';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox';
import { Input } from '@/components/ui/Input';
import { Label } from '@/components/ui/Label';
import { Select } from '@/components/ui/Select';
import { useTick } from '@/hooks/useTick';
import { projectHref } from '@/lib/nav/hrefs';
import { assigneesText, describeCounts, warningsText } from '@/lib/projects/importExport';

const SCOPE_LABELS: Record<ExportScope, string> = { all: 'All tasks', open: 'Open tasks', done: 'Done tasks' };
const SCOPE_OPTIONS = EXPORT_SCOPES.map((s) => ({ value: s, label: SCOPE_LABELS[s] }));

/** "From <project> at <url>, exported 2 min ago". */
export function RemoteSource({ remote, now }: { remote: RemoteImportResult['remote']; now: number }) {
  return (
    <p className="text-[13px] text-muted">
      From <strong className="text-fg">{remote.project.name}</strong> at{' '}
      <span className="font-mono text-xs">{remote.url}</span>
      {remote.exportedAt && (
        <>
          , exported <RelativeTime iso={remote.exportedAt} now={now} />
        </>
      )}
    </p>
  );
}

/**
 * "Import from another AWM" (Settings > Data, anchor `#import-remote`): the server pulls a project's export from another
 * board (`POST /api/projects/:id/import/remote`) and imports it. Preview runs the dry run; Import is enabled only for
 * an error-free preview of exactly the current form. The token lives in this component's state only: it is sent with
 * each request and never stored.
 */
export function RemoteImportCard({ projectId }: { projectId: string }) {
  const id = useId();
  const now = useTick(30_000);
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [remoteProject, setRemoteProject] = useState('');
  const [scope, setScope] = useState<ExportScope>('all');
  const [includeArchived, setIncludeArchived] = useState(true);
  const [documents, setDocuments] = useState(true);
  const [options, setOptions] = useState<ImportOptions>({});
  /** The request the shown preview was made for. */
  const [previewedKey, setPreviewedKey] = useState<string | null>(null);

  const preview = usePreviewRemoteImport(projectId);
  const run = useRunRemoteImport(projectId);

  const vars = (opts: ImportOptions = options): RemoteImportVars => ({
    url: url.trim(),
    project: remoteProject.trim(),
    ...(token ? { token } : {}),
    scope,
    includeArchived,
    documents,
    options: opts,
  });
  const current = vars();
  const key = JSON.stringify(current);
  const filled = current.url !== '' && current.project !== '';
  const result = preview.data;
  const stale = result !== undefined && previewedKey !== key;
  const done = run.data;

  const doPreview = (v: RemoteImportVars) => {
    run.reset();
    setPreviewedKey(JSON.stringify(v));
    preview.mutate(v);
  };
  const patch = (p: Partial<ImportOptions>) => setOptions((o) => ({ ...o, ...p }));
  const doImport = () =>
    run.mutate(current, {
      onSuccess: () => {
        preview.reset();
        setPreviewedKey(null);
      },
    });

  return (
    <SectionCard
      id="import-remote"
      title="Import from another AWM"
      intro="Move a project from another AWM board (on this machine or the LAN) into this one: the server pulls its export and imports it. Preview first; nothing is written until you import. The token is only sent with these requests and never stored."
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (filled && !preview.isPending) doPreview(current);
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <FormField id={`${id}-url`} label="Board URL" hint="Its base URL, e.g. http://192.168.1.20:4000">
            <Input
              id={`${id}-url`}
              mono
              type="url"
              inputMode="url"
              autoComplete="off"
              placeholder="http://192.168.1.20:4000"
              maxLength={REMOTE_IMPORT_URL_MAX}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </FormField>
          <FormField id={`${id}-token`} label="API token" hint="Leave empty when that board runs without one">
            <Input
              id={`${id}-token`}
              mono
              type="password"
              autoComplete="off"
              maxLength={REMOTE_IMPORT_URL_MAX}
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
          </FormField>
          <FormField id={`${id}-project`} label="Remote project" hint="Its name or id on that board">
            <Input
              id={`${id}-project`}
              autoComplete="off"
              maxLength={200}
              value={remoteProject}
              onChange={(e) => setRemoteProject(e.target.value)}
            />
          </FormField>
          <FormField id={`${id}-scope`} label="Tasks">
            <Select
              id={`${id}-scope`}
              aria-label="Remote import scope"
              value={scope}
              options={SCOPE_OPTIONS}
              onValueChange={(s: ExportScope) => setScope(s)}
            />
          </FormField>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <Label variant="inline">
            <Checkbox
              checked={includeArchived}
              onCheckedChange={(v) => setIncludeArchived(v === true)}
              aria-label="Include archived remote tasks"
            />
            Include archived
          </Label>
          <Label variant="inline">
            <Checkbox
              checked={documents}
              onCheckedChange={(v) => setDocuments(v === true)}
              aria-label="Include remote task documents"
            />
            Include documents
          </Label>
        </div>
        <MigrationOptions value={options} onChange={patch} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="submit" disabled={!filled || preview.isPending}>
            {preview.isPending ? 'Loading preview...' : 'Preview'}
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={!result?.ok || stale || preview.isPending || run.isPending}
            onClick={doImport}
          >
            {run.isPending ? 'Importing...' : result ? `Import ${result.counts.tasks} tasks` : 'Import'}
          </Button>
        </div>
      </form>

      <MutationError error={preview.error} detailed prefix={preview.error ? 'Preview failed: ' : ''} />
      <MutationError error={run.error} detailed prefix={run.error ? 'Import failed: ' : ''} />

      {result && (
        <div className="space-y-2 border-t border-divider pt-3">
          <RemoteSource remote={result.remote} now={now} />
          {stale && (
            <p className="text-[13px] text-amber-text">
              The form changed since this preview: preview again before importing.
            </p>
          )}
          <ImportPreview
            result={result}
            stale={stale || preview.isPending}
            skipDuplicateTitles={options.skipDuplicateTitles ?? false}
            onSkipDuplicateTitles={(skip) => {
              const next = { ...options, skipDuplicateTitles: skip };
              setOptions(next);
              doPreview(vars(next));
            }}
          />
        </div>
      )}

      {done && (
        <div className="space-y-2 border-t border-divider pt-3" role="status">
          <RemoteSource remote={done.remote} now={now} />
          <p className="text-sm">
            Imported <strong>{describeCounts(done)}</strong>.
          </p>
          {(done.counts.assigneesMapped ?? 0) > 0 && (
            <p className="text-[13px] text-fg-body">{assigneesText(done.counts.assigneesMapped ?? 0, false)}</p>
          )}
          {done.warningCount > 0 && <p className="text-[13px] text-muted">{warningsText(done.warningCount)}</p>}
          <Button asChild>
            <Link to={projectHref(projectId)}>Open the board</Link>
          </Button>
        </div>
      )}
    </SectionCard>
  );
}
