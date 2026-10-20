import type { DocumentMeta, DocumentVersionMeta } from '@awm/shared';
import { useDocument, useDocumentVersions } from '@/api/queries';
import { MarkdownText } from '@/components/common/MarkdownText';
import { MarkdownToggle } from '@/components/common/MarkdownToggle';
import { MutationError } from '@/components/common/MutationError';
import { Select, type SelectOption } from '@/components/ui/Select';
import { timeAgo } from '@/lib/format';
import { SupersededBadge } from './SupersededBadge';

/**
 * Options of the version picker, newest first: `v3 · current`, `v2 · alice · 5m ago`, ... Until the versions are
 * loaded (or for a document with one version) only the current one.
 */
export function versionOptions(
  doc: Pick<DocumentMeta, 'version'>,
  versions: DocumentVersionMeta[] | undefined,
  now: number,
): SelectOption[] {
  if (!versions?.length) return [{ value: String(doc.version), label: `v${doc.version} · current` }];
  return versions.map((v) => ({
    value: String(v.version),
    label:
      v.version === doc.version
        ? `v${v.version} · current`
        : `v${v.version} · ${v.agentName ?? v.userName ?? 'You'} · ${timeAgo(v.createdAt, now)}`,
  }));
}

/** The open preview of a document: version picker (when it has older versions), Rendered / Raw, the content. */
export function DocumentPreview({
  id,
  doc,
  version,
  now,
  onPickVersion,
}: {
  id: string;
  doc: DocumentMeta;
  version: number;
  now: number;
  onPickVersion: (version: number) => void;
}) {
  const hasOlder = doc.version > 1;
  const versions = useDocumentVersions(doc, hasOlder);
  const content = useDocument(doc.id, version, true);

  return (
    <div id={id} className="px-4 pb-3">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        {hasOlder && (
          <label className="inline-flex items-center gap-1.5 text-muted">
            Version
            <Select
              aria-label={`Version of ${doc.name}`}
              className="text-xs leading-normal"
              value={String(version)}
              options={versionOptions(doc, versions.data, now)}
              onValueChange={(v) => onPickVersion(Number(v))}
            />
          </label>
        )}
        {version < doc.version && <SupersededBadge tip={`v${doc.version} is the current version`} />}
        <MarkdownToggle className="ml-auto" />
      </div>
      <MutationError error={versions.error} size="xs" prefix="Could not load the versions: " />
      <div className="max-h-[480px] overflow-auto rounded-ctl bg-bg p-3 text-sm text-fg-body">
        {content.data ? (
          <MarkdownText source={content.data.content} />
        ) : content.error ? (
          <MutationError error={content.error} size="xs" prefix="Could not load the document: " />
        ) : (
          <p className="text-xs text-muted">Loading...</p>
        )}
      </div>
    </div>
  );
}
