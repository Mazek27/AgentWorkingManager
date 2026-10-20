import type { Project, ProjectMember, ProjectMemberRole, ProjectVisibility } from '@awm/shared';
import { useState } from 'react';
import {
  useProjectAccess,
  useRemoveProjectMember,
  useSetProjectMember,
  useSetProjectVisibility,
  useUsers,
} from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Select, type SelectOption } from '@/components/ui/Select';
import { Tip } from '@/components/ui/Tooltip';
import { useConfirm } from '@/hooks/useConfirm';
import { ROLE_LABELS } from '@/lib/agents/users';
import { addableUsers, hasActiveOwner } from '@/lib/projects/access';

const VISIBILITY_LABELS: Record<ProjectVisibility, string> = { open: 'Open', restricted: 'Restricted' };

const roleOptions = (viewer: boolean): SelectOption<ProjectMemberRole>[] => [
  { value: 'owner', label: 'Owner', disabled: viewer },
  { value: 'member', label: 'Member' },
];

function MemberRow({
  project,
  member,
  canManage,
  onRemove,
}: {
  project: Project;
  member: ProjectMember;
  canManage: boolean;
  onRemove: (m: ProjectMember) => void;
}) {
  const setMember = useSetProjectMember(project.id);
  const viewer = member.userRole === 'viewer';
  return (
    <li className="flex flex-col gap-1.5 py-2.5" aria-label={member.userName}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span
          className={
            member.active ? 'min-w-0 break-words font-semibold' : 'min-w-0 break-words font-semibold text-muted'
          }
        >
          {member.userName}
        </span>
        <Badge>{ROLE_LABELS[member.userRole]}</Badge>
        {!member.active && <Badge tip="Deactivated users keep their membership but cannot sign in">Deactivated</Badge>}
        {!canManage && (
          <Badge tone={member.role === 'owner' ? 'purple' : 'neutral'} semantic={member.role === 'owner'}>
            {member.role === 'owner' ? 'Owner' : 'Member'}
          </Badge>
        )}
        {canManage ? (
          <span className="ml-auto flex flex-wrap items-center gap-2">
            <Tip content={viewer ? 'Viewers cannot be owners' : undefined} wrap>
              <Select
                aria-label={`Project role of ${member.userName}`}
                size="sm"
                value={member.role}
                options={roleOptions(viewer)}
                disabled={setMember.isPending}
                onValueChange={(role) => setMember.mutate({ userId: member.userId, role })}
              />
            </Tip>
            <Button size="sm" onClick={() => onRemove(member)} aria-label={`Remove ${member.userName}`}>
              Remove
            </Button>
          </span>
        ) : null}
      </div>
      <MutationError error={setMember.error} />
    </li>
  );
}

function AddMember({ project, members }: { project: Project; members: ReadonlyArray<ProjectMember> }) {
  const users = useUsers();
  const setMember = useSetProjectMember(project.id);
  const candidates = addableUsers(users.data ?? [], members);
  const [userId, setUserId] = useState('');
  const [role, setRole] = useState<ProjectMemberRole>('member');
  const picked = candidates.find((u) => u.id === userId);
  const viewer = picked?.role === 'viewer';
  const effectiveRole: ProjectMemberRole = viewer ? 'member' : role;
  const options: SelectOption<string>[] = candidates.map((u) => ({
    value: u.id,
    label: `${u.name} (${ROLE_LABELS[u.role]})`,
    textValue: u.name,
  }));
  return (
    <div className="flex flex-col gap-1.5 border-t border-divider pt-3" role="group" aria-label="Add member">
      <div className="flex flex-wrap items-center gap-2">
        <Select
          aria-label="User to add"
          value={userId}
          options={options}
          placeholder={candidates.length === 0 ? 'No users to add' : 'Choose a user'}
          disabled={candidates.length === 0 || setMember.isPending}
          onValueChange={setUserId}
        />
        <Tip content={viewer ? 'Viewers cannot be owners' : undefined} wrap>
          <Select
            aria-label="Project role of the new member"
            value={effectiveRole}
            options={roleOptions(!!viewer)}
            disabled={setMember.isPending}
            onValueChange={setRole}
          />
        </Tip>
        <Button
          variant="primary"
          disabled={!picked || setMember.isPending}
          onClick={() =>
            picked && setMember.mutate({ userId: picked.id, role: effectiveRole }, { onSuccess: () => setUserId('') })
          }
        >
          {setMember.isPending ? 'Adding...' : 'Add'}
        </Button>
      </div>
      <MutationError error={setMember.error} />
    </div>
  );
}

/**
 * Settings -> Access (CONTRACT "Project access"): the project's visibility (open = everyone signed in, restricted = its
 * members and admins) and its members with their project role. Only an owner / admin (`canManage`) edits; everyone else
 * sees the same facts read-only. Restricted needs an active owner (the server answers 409 otherwise).
 */
export function AccessSection({ project }: { project: Project }) {
  const access = useProjectAccess(project.id);
  const setVisibility = useSetProjectVisibility(project.id);
  const remove = useRemoveProjectMember(project.id);
  const del = useConfirm<ProjectMember>();
  const data = access.data;
  const visibility = data?.visibility ?? project.visibility;
  const members = data?.members ?? [];
  const canManage = data?.canManage ?? false;
  const owner = hasActiveOwner(members);

  return (
    <SectionCard
      id="access"
      title="Access"
      intro="Open: everyone signed in to this board sees the project. Restricted: only its members (and admins)."
    >
      {access.isError && <MutationError error={access.error} />}
      <div className="flex flex-col gap-1.5">
        <span id="access-visibility" className="text-[13px] font-semibold">
          Visibility
        </span>
        {canManage ? (
          <div className="flex flex-wrap items-center gap-2">
            <Tip content={!owner && visibility === 'open' ? 'Add an owner first' : undefined} wrap>
              <Select
                aria-labelledby="access-visibility"
                value={visibility}
                options={[
                  { value: 'open', label: VISIBILITY_LABELS.open },
                  { value: 'restricted', label: VISIBILITY_LABELS.restricted, disabled: !owner },
                ]}
                disabled={setVisibility.isPending}
                onValueChange={(v) => v !== visibility && setVisibility.mutate(v)}
              />
            </Tip>
          </div>
        ) : (
          <span>{VISIBILITY_LABELS[visibility]}</span>
        )}
        <MutationError error={setVisibility.error} />
      </div>

      <div className="flex flex-col gap-1">
        <span className="text-[13px] font-semibold">Members</span>
        {members.length === 0 ? (
          <p className="text-muted">
            No members yet. Members matter once the project is restricted; owners can manage access.
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-divider" aria-label="Project members">
            {members.map((m) => (
              <MemberRow key={m.userId} project={project} member={m} canManage={canManage} onRemove={del.ask} />
            ))}
          </ul>
        )}
      </div>
      {canManage && <AddMember project={project} members={members} />}

      <ConfirmDialog
        {...del.dialogProps}
        title="Remove member"
        confirmLabel="Remove"
        mutation={remove}
        onConfirm={() => del.target && remove.mutate(del.target.userId, { onSuccess: del.close })}
      >
        Remove {del.target?.userName} from {project.name}?
        {visibility === 'restricted' && ' They will no longer see it.'}
      </ConfirmDialog>
    </SectionCard>
  );
}
