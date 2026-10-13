import { useState } from 'react';
import type { User } from '@awm/shared';
import { useUpdateUser } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';

/** Admin-only inline email edit: Input + Save; an empty field clears the address. */
export function UserEmailEditor({ user }: { user: User }) {
  const update = useUpdateUser();
  const [value, setValue] = useState(user.email ?? '');
  const next = value.trim() === '' ? null : value.trim();
  const dirty = next !== user.email;
  return (
    <form
      aria-label={`Email of ${user.name}`}
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !update.isPending) update.mutate({ id: user.id, patch: { email: next } });
      }}
    >
      <Input
        type="email"
        aria-label={`Email address of ${user.name}`}
        placeholder="no email"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="w-64 max-w-full"
      />
      <Button type="submit" size="xs" disabled={!dirty || update.isPending}>
        Save email
      </Button>
      <MutationError error={update.error} conflict="This email is already used by another user." />
    </form>
  );
}
