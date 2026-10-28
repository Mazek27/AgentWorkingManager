import type { Device, DeviceSession } from '@awm/shared';
import { useMemo } from 'react';
import { useDeleteDevice, useDevices, useMe, useRevokeDevice, useRevokeDeviceSession, useUsers } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { PageHeader } from '@/components/common/PageHeader';
import { SectionCard } from '@/components/common/SectionCard';
import { DeviceRow } from '@/components/devices/DeviceRow';
import { useConfirm } from '@/hooks/useConfirm';
import { useTick } from '@/hooks/useTick';

/**
 * `/devices` (CONTRACT "Devices and forward-auth", admin): requests waiting for a decision on top, then the known
 * devices with their services. Live: `device.changed` invalidates `['devices']`.
 */
export function DevicesPage() {
  const me = useMe();
  const canManage = me.data?.canManageUsers ?? false;
  const devices = useDevices(canManage);
  const users = useUsers();
  const now = useTick();
  const revoke = useRevokeDevice();
  const remove = useDeleteDevice();
  const revokeSession = useRevokeDeviceSession();
  const revokeAsk = useConfirm<Device>();
  const deleteAsk = useConfirm<Device>();
  const sessionAsk = useConfirm<{ device: Device; session: DeviceSession }>();

  const choices = useMemo(
    () => (users.data ?? []).filter((u) => u.deactivatedAt === null).map((u) => ({ id: u.id, name: u.name })),
    [users.data],
  );
  const list = devices.data?.devices ?? [];
  const pending = list.filter((d) => d.status === 'pending');
  const rest = list.filter((d) => d.status !== 'pending');
  const meId = me.data?.user?.id ?? null;

  if (!me.isPending && !canManage) return <EmptyState title="Devices are managed by an admin" />;

  const row = (d: Device) => (
    <DeviceRow
      key={d.id}
      device={d}
      now={now}
      users={choices}
      meId={meId}
      onRevoke={revokeAsk.ask}
      onDelete={deleteAsk.ask}
      onRevokeSession={(device, session) => sessionAsk.ask({ device, session })}
    />
  );

  return (
    <div className="flex max-w-[860px] flex-col gap-5">
      <PageHeader
        title="Devices"
        subtitle="Phones and tablets that may open the services behind the proxy. Approve a request to let a device in."
      />
      {devices.isPending && <Loading />}
      <MutationError error={devices.error} />
      {pending.length > 0 && (
        <SectionCard title="Waiting for approval" headingId="h-devices-pending" padding="none">
          <ul aria-label="Pending device requests" className="flex flex-col px-5 pb-3">
            {pending.map(row)}
          </ul>
        </SectionCard>
      )}
      {!devices.isPending && !devices.error && list.length === 0 && (
        <EmptyState
          title="No devices yet"
          description="A device that opens a service behind the proxy is sent to the board and asks for access; its request shows up here."
        />
      )}
      {rest.length > 0 && (
        <SectionCard title="Devices" headingId="h-devices" padding="none">
          <ul aria-label="Devices list" className="flex flex-col px-5 pb-3">
            {rest.map(row)}
          </ul>
        </SectionCard>
      )}
      <ConfirmDialog
        {...revokeAsk.dialogProps}
        title={`Revoke ${revokeAsk.target?.name ?? 'device'}?`}
        confirmLabel="Revoke"
        pendingLabel="Revoking…"
        danger
        mutation={revoke}
        onConfirm={() => {
          if (revokeAsk.target) revoke.mutate(revokeAsk.target.id, { onSuccess: revokeAsk.close });
        }}
      >
        The device loses access on all hosts at once. It has to ask again as a new device.
      </ConfirmDialog>
      <ConfirmDialog
        {...deleteAsk.dialogProps}
        title={`Delete ${deleteAsk.target?.name ?? 'device'}?`}
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        danger
        mutation={remove}
        onConfirm={() => {
          if (deleteAsk.target) remove.mutate(deleteAsk.target.id, { onSuccess: deleteAsk.close });
        }}
      >
        The device and its sessions are removed; access ends on all hosts.
      </ConfirmDialog>
      <ConfirmDialog
        {...sessionAsk.dialogProps}
        title={`Revoke the session on ${sessionAsk.target?.session.host ?? 'this host'}?`}
        confirmLabel="Revoke"
        pendingLabel="Revoking…"
        danger
        mutation={revokeSession}
        onConfirm={() => {
          if (sessionAsk.target)
            revokeSession.mutate(
              { id: sessionAsk.target.device.id, sessionId: sessionAsk.target.session.id },
              { onSuccess: sessionAsk.close },
            );
        }}
      >
        The device passes through the connect step again on this host, without a form.
      </ConfirmDialog>
    </div>
  );
}
