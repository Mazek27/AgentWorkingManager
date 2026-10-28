import { type Device, DeviceNameSchema, type DeviceSession, type DeviceStatus } from '@awm/shared';
import { type FormEvent, useState } from 'react';
import { useApproveDevice, useRejectDevice, useRenameDevice } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import type { BadgeProps } from '@/components/ui/Badge';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';

/** State family: pending amber, approved green, rejected neutral, revoked red. */
const STATUS_CHIP: Record<DeviceStatus, Pick<BadgeProps, 'tone' | 'dot'>> = {
  pending: { tone: 'amber', dot: 'amber' },
  approved: { tone: 'green', dot: 'green' },
  rejected: { tone: 'neutral', dot: 'neutral' },
  revoked: { tone: 'red', dot: 'red' },
};

/** Value of the "no user" entry of the approve picker (a Select value cannot be null). */
export const NO_USER = '__none__';

export interface UserChoice {
  id: string;
  name: string;
}

function SessionLine({
  session,
  now,
  onRevoke,
}: {
  session: DeviceSession;
  now: number;
  onRevoke: (session: DeviceSession) => void;
}) {
  const live = session.revokedAt === null;
  return (
    <li className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      <span className={live ? 'font-mono' : 'font-mono text-muted line-through'}>{session.host}</span>
      <span className="text-muted">
        {session.lastSeenAt ? (
          <>
            last seen <RelativeTime iso={session.lastSeenAt} now={now} />
          </>
        ) : (
          'not used yet'
        )}
      </span>
      {!live && <Badge>revoked</Badge>}
      {live && (
        <Button
          size="xs"
          variant="danger"
          aria-label={`Revoke session on ${session.host}`}
          onClick={() => onRevoke(session)}
        >
          Revoke
        </Button>
      )}
    </li>
  );
}

/**
 * One device on the Devices page: name, status chip, user, last seen / IP / user agent and its host sessions.
 * Pending: user picker + Approve / Reject. Approved: Revoke. Always: Rename and Delete. Revoke, delete and session
 * revoke ask for confirmation in the page (callbacks).
 */
export function DeviceRow({
  device,
  now,
  users,
  meId,
  onRevoke,
  onDelete,
  onRevokeSession,
}: {
  device: Device;
  now: number;
  users: ReadonlyArray<UserChoice>;
  meId: string | null;
  onRevoke: (device: Device) => void;
  onDelete: (device: Device) => void;
  onRevokeSession: (device: Device, session: DeviceSession) => void;
}) {
  const approve = useApproveDevice();
  const reject = useRejectDevice();
  const rename = useRenameDevice();
  const [pick, setPick] = useState<string>(meId ?? NO_USER);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(device.name);
  const [nameError, setNameError] = useState<string | null>(null);
  const pending = device.status === 'pending';
  const options = [{ value: NO_USER, label: 'No user' }, ...users.map((u) => ({ value: u.id, label: u.name }))];

  const submitName = (e: FormEvent) => {
    e.preventDefault();
    const parsed = DeviceNameSchema.safeParse(name);
    if (!parsed.success) {
      setNameError(parsed.error.issues[0]?.message ?? 'Invalid name');
      return;
    }
    setNameError(null);
    rename.mutate({ id: device.id, input: { name: parsed.data } }, { onSuccess: () => setEditing(false) });
  };

  return (
    <li className="flex flex-col gap-2 border-t border-line py-3 first:border-t-0">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
        {editing ? (
          <form onSubmit={submitName} aria-label="Rename device" className="flex flex-wrap items-center gap-2">
            <Input aria-label="Device name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
            <Button type="submit" size="xs" variant="primary" disabled={rename.isPending}>
              Save
            </Button>
            <Button type="button" size="xs" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </form>
        ) : (
          <span className="text-sm font-semibold">{device.name}</span>
        )}
        <Badge {...STATUS_CHIP[device.status]} semantic>
          {device.status}
        </Badge>
        <span className="text-xs text-muted">{device.user ? `acts as ${device.user.name}` : 'no user'}</span>
        <span className="flex-1" />
        {pending && (
          <>
            <Select
              aria-label="Approve as user"
              value={pick}
              onValueChange={setPick}
              options={options}
              className="w-auto"
            />
            <Button
              size="xs"
              variant="primary"
              disabled={approve.isPending}
              onClick={() => approve.mutate({ id: device.id, input: { userId: pick === NO_USER ? null : pick } })}
            >
              Approve
            </Button>
            <Button size="xs" variant="danger" disabled={reject.isPending} onClick={() => reject.mutate(device.id)}>
              Reject
            </Button>
          </>
        )}
        {device.status === 'approved' && (
          <Button size="xs" variant="danger" onClick={() => onRevoke(device)}>
            Revoke
          </Button>
        )}
        {!editing && (
          <Button size="xs" aria-label={`Rename ${device.name}`} onClick={() => setEditing(true)}>
            Rename
          </Button>
        )}
        <Button size="xs" variant="danger" aria-label={`Delete ${device.name}`} onClick={() => onDelete(device)}>
          Delete
        </Button>
      </div>
      <p className="text-xs text-muted">
        requested <RelativeTime iso={device.createdAt} now={now} />
        {device.lastSeenAt && (
          <>
            {' · last seen '}
            <RelativeTime iso={device.lastSeenAt} now={now} />
          </>
        )}
        {device.lastIp && <span className="font-mono">{` · ${device.lastIp}`}</span>}
        {device.userAgent && <span className="break-all">{` · ${device.userAgent}`}</span>}
      </p>
      {nameError && (
        <p role="alert" className="text-xs text-red-text">
          {nameError}
        </p>
      )}
      {device.sessions.length > 0 && (
        <ul aria-label="Services" className="flex flex-col gap-1 pl-3">
          {device.sessions.map((s) => (
            <SessionLine key={s.id} session={s} now={now} onRevoke={(session) => onRevokeSession(device, session)} />
          ))}
        </ul>
      )}
      <MutationError error={approve.error} conflict="This request was already decided." />
      <MutationError error={reject.error} conflict="This request was already decided." />
      <MutationError error={rename.error} />
    </li>
  );
}
