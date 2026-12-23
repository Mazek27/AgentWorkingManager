import type {
  CreateProjectInput,
  Project,
  ProjectNotes,
  ProjectWithCounts,
  SetProjectNotesInput,
  UpdateProjectInput,
} from '@awm/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys } from '@/api/keys';

export type { ProjectWithCounts };

export function useProjects() {
  return useQuery({
    queryKey: keys.projects(),
    queryFn: () => apiFetch<ProjectWithCounts[]>('/api/projects'),
  });
}

export function useProject(id: string) {
  return useQuery({
    queryKey: keys.project(id),
    queryFn: () => apiFetch<Project>(`/api/projects/${encodeURIComponent(id)}`),
  });
}

/** Full project notes (version 0 / notes null when never written). */
export function useProjectNotes(projectId: string) {
  return useQuery({
    queryKey: keys.projectNotes(projectId),
    queryFn: () => apiFetch<ProjectNotes>(`/api/projects/${encodeURIComponent(projectId)}/notes`),
  });
}

export function useCreateProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateProjectInput) =>
      apiFetch<Project>('/api/projects', { method: 'POST', ...jsonBody(input) }),
    onSettled: (project) => {
      void qc.invalidateQueries({ queryKey: keys.projects() });
      if (project) {
        invalidateForEvent(qc, { type: 'project.changed', projectId: project.id });
        invalidateForEvent(qc, { type: 'activity.added', projectId: project.id });
      }
    },
  });
}

export function useUpdateProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: UpdateProjectInput }) =>
      apiFetch<Project>(`/api/projects/${encodeURIComponent(id)}`, { method: 'PATCH', ...jsonBody(patch) }),
    onSuccess: (project) => {
      qc.setQueryData(keys.project(project.id), project);
    },
    onSettled: (_data, _err, vars) => {
      invalidateForEvent(qc, { type: 'project.changed', projectId: vars.id });
      invalidateForEvent(qc, { type: 'activity.added', projectId: vars.id });
    },
  });
}

/** Deletes an empty project (`DELETE /api/projects/:id`, 204); 409 names what still blocks it. */
export function useDeleteProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSuccess: (_data, id) => {
      // Drop it from the list before the page under `/` renders; the rest as for the live event.
      qc.setQueryData<ProjectWithCounts[]>(keys.projects(), (list) => list?.filter((p) => p.id !== id));
      invalidateForEvent(qc, { type: 'project.deleted', projectId: id });
    },
  });
}

/** Saves the project notes as the human (UI); a stale `baseVersion` fails with ApiError 409. */
export function useSetProjectNotes(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SetProjectNotesInput) =>
      apiFetch<ProjectNotes>(`/api/projects/${encodeURIComponent(projectId)}/notes`, {
        method: 'PUT',
        ...jsonBody(input),
      }),
    onSuccess: (notes) => {
      qc.setQueryData(keys.projectNotes(projectId), notes);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.project(projectId) });
      void qc.invalidateQueries({ queryKey: keys.activity(projectId) });
    },
  });
}
