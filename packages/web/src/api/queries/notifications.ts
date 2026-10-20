import type {
  MarkNotificationsReadInput,
  MyNotificationSettings,
  NotificationFeed,
  NotificationSettings,
  NotifyKind,
  ProjectNotificationOverrideInput,
} from '@awm/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { useMe } from '@/api/queries/users';

const FEED_PAGE = 50;
/** Rows the desktop notifier reads per fetch: one `notification.changed` brings at most a few new rows. */
export const TOAST_PAGE = 10;
const SETTINGS_PATH = '/api/me/notification-settings';
const projectOverridePath = (projectId: string) => `${SETTINGS_PATH}/projects/${encodeURIComponent(projectId)}`;

/**
 * The signed-in user's in-app notification feed, newest first, paged by `nextBefore`
 * (`GET /api/me/notifications`). Disabled for anonymous viewers (the endpoint answers 409).
 */
export function useNotificationFeed({ unread = false, kind }: { unread?: boolean; kind?: NotifyKind } = {}) {
  const me = useMe();
  return useInfiniteQuery({
    queryKey: keys.notificationFeed(unread, kind),
    enabled: !!me.data?.user,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const q = new URLSearchParams({ limit: String(FEED_PAGE) });
      if (unread) q.set('unread', '1');
      if (kind) q.set('kind', kind);
      if (pageParam) q.set('before', pageParam);
      return apiFetch<NotificationFeed>(`/api/me/notifications?${q.toString()}`);
    },
    getNextPageParam: (last) => last.nextBefore ?? undefined,
  });
}

/**
 * The signed-in user's unread notification count for badges (`GET /api/me/notifications/unread-count`), without
 * the feed rows. Disabled (0) for anonymous viewers.
 */
export function useUnreadNotificationCount(): number {
  const me = useMe();
  return (
    useQuery({
      queryKey: keys.notificationUnreadCount(),
      enabled: !!me.data?.user,
      queryFn: () => apiFetch<{ unreadCount: number }>('/api/me/notifications/unread-count'),
    }).data?.unreadCount ?? 0
  );
}

/**
 * The newest `TOAST_PAGE` unread notifications, the source of the desktop notifier's toasts (one small page, no
 * paging). Disabled for anonymous viewers.
 */
export function useNotificationToastFeed() {
  const me = useMe();
  return useQuery({
    queryKey: keys.notificationToasts(),
    enabled: !!me.data?.user,
    queryFn: () => apiFetch<NotificationFeed>(`/api/me/notifications?unread=1&limit=${TOAST_PAGE}`),
  });
}

/** Marks notifications read (`{ids}` or `{all: true}`); the feed and its unread count refetch. */
export function useMarkNotificationsRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: MarkNotificationsReadInput) =>
      apiFetch<{ unreadCount: number }>('/api/me/notifications/read', { method: 'POST', ...jsonBody(input) }),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.notifications() }),
  });
}

/** Global settings, per-project overrides and the built-in defaults (`GET /api/me/notification-settings`). */
export function useNotificationSettings() {
  const me = useMe();
  return useQuery({
    queryKey: keys.notificationSettings(),
    enabled: !!me.data?.user,
    queryFn: () => apiFetch<MyNotificationSettings>(SETTINGS_PATH),
  });
}

function useSettingsMutation<V>(request: (vars: V) => Promise<MyNotificationSettings>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: request,
    onSuccess: (data) => qc.setQueryData(keys.notificationSettings(), data),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.notificationSettings() }),
  });
}

/** Replaces the user's global notification settings (`PUT /api/me/notification-settings`). */
export function useSaveNotificationSettings() {
  return useSettingsMutation((input: NotificationSettings) =>
    apiFetch<MyNotificationSettings>(SETTINGS_PATH, { method: 'PUT', ...jsonBody(input) }),
  );
}

/** Replaces the user's override for one project (settings + `muted`). */
export function useSaveProjectOverride() {
  return useSettingsMutation(
    ({ projectId, override }: { projectId: string; override: ProjectNotificationOverrideInput }) =>
      apiFetch<MyNotificationSettings>(projectOverridePath(projectId), { method: 'PUT', ...jsonBody(override) }),
  );
}

/** Removes the override of a project; the global settings apply there again. */
export function useDeleteProjectOverride() {
  return useSettingsMutation((projectId: string) =>
    apiFetch<MyNotificationSettings>(projectOverridePath(projectId), { method: 'DELETE' }),
  );
}
