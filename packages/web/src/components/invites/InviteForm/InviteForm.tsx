import { type InviteResult, USER_ROLES, type UserRole } from '@awm/shared';
import { type FormEvent, useState } from 'react';
import { useCreateInvite } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { ROLE_HINTS, ROLE_LABELS } from '@/lib/agents/users';

export interface InviteProject {
  id: string;
  name: string;
}

export interface InviteFormProps {
  /** Admin / anonymous owner: any role, projects optional. Project owner: member / viewer only, at least one project. */
  isAdmin: boolean;
  /** The projects that can be ticked (admin: all; owner: those he owns). */
  projects: InviteProject[];
  /** Show the optional e-mail field (only when the board can send mail). */
  showEmail?: boolean;
  onCreated: (result: InviteResult, email: string | null) => void;
}

/** Role + projects (+ e-mail) + Create invite: hands the one-time link to `onCreated`. */
export function InviteForm({ isAdmin, projects, showEmail = false, onCreated }: InviteFormProps) {
  const create = useCreateInvite();
  const roles = isAdmin ? USER_ROLES : USER_ROLES.filter((r) => r !== 'admin');
  const options = roles.map((r) => ({
    value: r,
    label: ROLE_LABELS[r],
    textValue: `${ROLE_LABELS[r]} ${ROLE_HINTS[r]}`,
  }));
  const [role, setRole] = useState<UserRole>('member');
  const [picked, setPicked] = useState<string[]>([]);
  const [email, setEmail] = useState('');
  const needsProject = !isAdmin && picked.length === 0;

  const toggle = (id: string, on: boolean) => setPicked((cur) => (on ? [...cur, id] : cur.filter((x) => x !== id)));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (create.isPending || needsProject) return;
    const mail = showEmail ? email.trim() : '';
    create.mutate(
      { role, projectIds: picked, ...(mail ? { email: mail } : {}) },
      {
        onSuccess: (result) => {
          setPicked([]);
          setEmail('');
          onCreated(result, mail || null);
        },
      },
    );
  };

  return (
    <form onSubmit={submit} aria-label="Invite user" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Select aria-label="Invite role" value={role} onValueChange={setRole} options={options} className="w-auto" />
        {showEmail && (
          <Input
            type="email"
            aria-label="Invite e-mail"
            placeholder="E-mail (optional)"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-56"
          />
        )}
        <Button type="submit" variant="primary" disabled={create.isPending || needsProject}>
          {create.isPending ? 'Creating…' : 'Create invite'}
        </Button>
      </div>
      {projects.length > 0 ? (
        <fieldset className="flex flex-col gap-1">
          <legend className="mb-1 text-xs text-muted">
            {isAdmin ? 'Projects the new user joins (none = no project membership)' : 'Projects the new user joins'}
          </legend>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {projects.map((p) => (
              <label key={p.id} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={picked.includes(p.id)}
                  onCheckedChange={(v) => toggle(p.id, v === true)}
                  aria-label={`Project ${p.name}`}
                />
                {p.name}
              </label>
            ))}
          </div>
        </fieldset>
      ) : (
        !isAdmin && <p className="text-xs text-muted">You own no project yet; invites need at least one.</p>
      )}
      <MutationError error={create.error} />
    </form>
  );
}
