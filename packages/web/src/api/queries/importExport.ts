import type {
  ImportOptions,
  ImportRequest,
  ImportResult,
  ImportSource,
  RemoteImportRequest,
  RemoteImportResult,
} from '@awm/shared';
import { type QueryClient, useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError, apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { download } from '@/lib/browser/download';
import {
  exportFileName,
  exportQuery,
  fileNameFromDisposition,
  type TasksExportOptions,
} from '@/lib/projects/importExport';

// ---------------------------------------------------------------------------
// Task export / import (CONTRACT "Export and import")
// ---------------------------------------------------------------------------

export interface ImportVars {
  source: ImportSource;
  content: string;
  options?: ImportOptions;
}

const post = (projectId: string, body: ImportRequest) =>
  apiFetch<ImportResult>(`/api/projects/${encodeURIComponent(projectId)}/import`, {
    method: 'POST',
    ...jsonBody(body),
  });

/**
 * Dry run: the full import pipeline rolled back. A mutation (not a query) because the body is the whole file; the
 * dialog calls it again on every mapping / option change.
 */
export function usePreviewImport(projectId: string) {
  return useMutation({
    mutationFn: (v: ImportVars) => post(projectId, { ...v, dryRun: true }),
  });
}

/** The real import; success refreshes everything an import can touch (tasks, labels, milestones, projects, overview). */
export function useRunImport(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: ImportVars) => post(projectId, { ...v, dryRun: false }),
    onSuccess: () => invalidateAfterImport(qc, projectId),
  });
}

/** Everything an import can touch (tasks, labels, milestones, projects, overview). */
function invalidateAfterImport(qc: QueryClient, projectId: string) {
  invalidateForEvent(qc, { type: 'task.changed', projectId });
  invalidateForEvent(qc, { type: 'label.changed', projectId });
  invalidateForEvent(qc, { type: 'milestone.changed', projectId });
  invalidateForEvent(qc, { type: 'project.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

// ---------------------------------------------------------------------------
// Remote import (CONTRACT "Export and import" -> "Remote import")
// ---------------------------------------------------------------------------

/** `RemoteImportRequest` without `dryRun` (the hook sets it). The token is sent per request and never stored. */
export type RemoteImportVars = Omit<RemoteImportRequest, 'dryRun'>;

const postRemote = (projectId: string, body: RemoteImportRequest) =>
  apiFetch<RemoteImportResult>(`/api/projects/${encodeURIComponent(projectId)}/import/remote`, {
    method: 'POST',
    ...jsonBody(body),
  });

/** Dry run of a remote import: the server pulls the other board's export and previews the import (rolled back). */
export function usePreviewRemoteImport(projectId: string) {
  return useMutation({
    mutationFn: (v: RemoteImportVars) => postRemote(projectId, { ...v, dryRun: true }),
  });
}

/** The real remote import; success refreshes everything an import can touch. */
export function useRunRemoteImport(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: RemoteImportVars) => postRemote(projectId, { ...v, dryRun: false }),
    onSuccess: () => invalidateAfterImport(qc, projectId),
  });
}

/** Fetches the task export and saves it (name from `Content-Disposition`, else `exportFileName`). Throws ApiError. */
export async function downloadTasksExport(
  projectId: string,
  projectName: string,
  opts: TasksExportOptions,
): Promise<string> {
  const path = `/api/projects/${encodeURIComponent(projectId)}/export/tasks${exportQuery(opts)}`;
  let res: Response;
  try {
    res = await fetch(path);
  } catch (err) {
    throw new ApiError(0, err instanceof Error ? err.message : 'Network error');
  }
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`.trim();
    try {
      const body = (await res.json()) as { error?: unknown };
      if (typeof body.error === 'string') message = body.error;
    } catch {
      // non-JSON error body
    }
    throw new ApiError(res.status, message);
  }
  const name =
    fileNameFromDisposition(res.headers.get('Content-Disposition')) ?? exportFileName(projectName, opts.format);
  download(await res.text(), name, opts.format === 'json' ? 'application/json' : 'text/csv');
  return name;
}
