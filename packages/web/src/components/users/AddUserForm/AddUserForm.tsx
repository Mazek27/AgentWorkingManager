import { useState, type FormEvent } from 'react';
import { USER_NAME_MAX, USER_ROLES, type UserRole, type UserTokenResult } from '@awm/shared';
import { useCreateUser } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { ROLE_HINTS, ROLE_LABELS } from '@/lib/agents/users';

export const ROLE_OPTIONS = USER_ROLES.map((r) => ({ value: r, label: ROLE_LABELS[r], textValue: `${ROLE_LABELS[r]} ${ROLE_HINTS[r]}` }));

/** Name + role + Add: creates a user (admin only) and hands the one-time login link to `onCreated`. */
export function AddUserForm({ onCreated }: { onCreated: (result: UserTokenResult) => void }) {
  const create = useCreateUser();
  const [name, setName] = useState('');
  const [role, setRole] = useState<UserRole>('member');
  const [email, setEmail] = useState('');

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const value = name.trim();
    if (!value || create.isPending) return;
    create.mutate(
      { name: value, role, ...(email.trim() ? { email: email.trim() } : {}) },
      {
        onSuccess: (result) => {
          setName('');
          setEmail('');
          setRole('member');
          onCreated(result);
        },
      },
    );
  };

  return (
    <form onSubmit={submit} aria-label="Add user" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label="User name"
          placeholder="Name"
          maxLength={USER_NAME_MAX}
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="w-48"
        />
        <Input
          type="email"
          aria-label="User email"
          placeholder="Email (optional)"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="w-56"
        />
        <Select aria-label="Role" value={role} onValueChange={setRole} options={ROLE_OPTIONS} className="w-auto" />
        <Button type="submit" variant="primary" disabled={create.isPending || name.trim() === ''}>
          {create.isPending ? 'Adding…' : 'Add user'}
        </Button>
      </div>
      <MutationError error={create.error} conflict="A user with this name already exists." />
    </form>
  );
}
