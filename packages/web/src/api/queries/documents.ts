import type { DocumentMeta, DocumentVersionMeta, TaskDocument } from '@awm/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';
import { invalidateTask } from '@/api/queries/invalidation';

type DocRef = Pick<DocumentMeta, 'id' | 'taskId'>;

/** URL of one version of a document; `raw` = the Markdown itself as a download (`Content-Disposition: attachment`). */
export function documentUrl(documentId: string, version?: number, raw = false): string {
  const q = new URLSearchParams();
  if (version !== undefined) q.set('version', String(version));
  if (raw) q.set('raw', '1');
  const qs = q.toString();
  return `/api/documents/${encodeURIComponent(documentId)}${qs ? `?${qs}` : ''}`;
}

/**
 * Content of version `version` of a document (the current one included). A version never changes, so it is fetched
 * once and never refetched; lazy (only while `enabled`, i.e. the preview is open).
 */
export function useDocument(documentId: string, version: number, enabled: boolean) {
  return useQuery({
    queryKey: keys.document(documentId, version),
    queryFn: () => apiFetch<TaskDocument>(documentUrl(documentId, version)),
    staleTime: Infinity,
    enabled,
  });
}

/** Kept versions of a document, newest first, the current one included. Lazy; `task.changed` refreshes it. */
export function useDocumentVersions(doc: DocRef, enabled: boolean) {
  return useQuery({
    queryKey: keys.documentVersions(doc.taskId, doc.id),
    queryFn: () => apiFetch<DocumentVersionMeta[]>(`/api/documents/${encodeURIComponent(doc.id)}/versions`),
    enabled,
  });
}

export interface DeleteDocumentVars extends DocRef {
  projectId: string;
}

/** Hard delete of a document with its versions (`DELETE /api/documents/:id`, `document.deleted`). */
export function useDeleteDocument() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: DeleteDocumentVars) =>
      apiFetch<void>(`/api/documents/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSettled: (_data, _err, vars) => invalidateTask(qc, vars.projectId, vars.taskId),
  });
}
