import type {
  ApproveDeviceInput,
  CreateDeviceRequestInput,
  Device,
  DeviceList,
  DeviceRequestState,
  UpdateDeviceInput,
} from '@awm/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { SHORT_STALE_MS } from '@/api/staleTime';

/** How often the connect page asks whether an admin has decided (CONTRACT "Devices and forward-auth"). */
export const DEVICE_POLL_MS = 2500;

const devicePath = (id: string) => `/api/devices/${encodeURIComponent(id)}`;

/** Devices for the Devices page (`GET /api/devices`, admin only; pending first). `device.changed` refetches it. */
export function useDevices(enabled = true) {
  return useQuery({
    queryKey: keys.devices(),
    queryFn: () => apiFetch<DeviceList>('/api/devices'),
    enabled,
    staleTime: SHORT_STALE_MS,
  });
}

function useDeviceMutation<V, R>(mutationFn: (vars: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({ mutationFn, onSettled: () => qc.invalidateQueries({ queryKey: keys.devices() }) });
}

/** `POST /api/devices/:id/approve` (pending only); `userId` picks the user the device acts for. */
export function useApproveDevice() {
  return useDeviceMutation(({ id, input }: { id: string; input: ApproveDeviceInput }) =>
    apiFetch<Device>(`${devicePath(id)}/approve`, { method: 'POST', ...jsonBody(input) }),
  );
}

/** `POST /api/devices/:id/reject` (pending only). */
export function useRejectDevice() {
  return useDeviceMutation((id: string) => apiFetch<Device>(`${devicePath(id)}/reject`, { method: 'POST' }));
}

/** `POST /api/devices/:id/revoke` (approved only): ends the device and its sessions on every host. */
export function useRevokeDevice() {
  return useDeviceMutation((id: string) => apiFetch<Device>(`${devicePath(id)}/revoke`, { method: 'POST' }));
}

/** `PATCH /api/devices/:id`: rename. */
export function useRenameDevice() {
  return useDeviceMutation(({ id, input }: { id: string; input: UpdateDeviceInput }) =>
    apiFetch<Device>(devicePath(id), { method: 'PATCH', ...jsonBody(input) }),
  );
}

/** `DELETE /api/devices/:id`: removes the device with its sessions. */
export function useDeleteDevice() {
  return useDeviceMutation((id: string) => apiFetch<void>(devicePath(id), { method: 'DELETE' }));
}

/** `DELETE /api/devices/:id/sessions/:sessionId`: revokes one host session. */
export function useRevokeDeviceSession() {
  return useDeviceMutation(({ id, sessionId }: { id: string; sessionId: string }) =>
    apiFetch<Device>(`${devicePath(id)}/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }),
  );
}

/** `POST /api/devices/request` (public): asks for access from this browser; the server sets the request cookie. */
export function useCreateDeviceRequest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateDeviceRequestInput) =>
      apiFetch<DeviceRequestState>('/api/devices/request', { method: 'POST', ...jsonBody(input) }),
    onSuccess: (state) => qc.setQueryData(keys.deviceRequest(), state),
  });
}

/**
 * `GET /api/devices/request` (public): the state of this browser's request. Polls every `DEVICE_POLL_MS` while
 * `pending`; any other state stops it.
 */
export function useDeviceRequest() {
  return useQuery({
    queryKey: keys.deviceRequest(),
    queryFn: () => apiFetch<DeviceRequestState>('/api/devices/request'),
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchInterval: (query) => (query.state.data?.status === 'pending' ? DEVICE_POLL_MS : false),
  });
}
