import { type FormEvent, useState } from 'react';
import { useNavigate } from 'react-router';
import { useCreateProject } from '@/api/queries';
import { FormField } from '@/components/common/FormField';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/Textarea';

export function NewProjectForm({ onDone }: { onDone: () => void }) {
  const navigate = useNavigate();
  const create = useCreateProject();
  const [name, setName] = useState('');
  const [rootPath, setRootPath] = useState('');
  const [description, setDescription] = useState('');

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    create.mutate(
      {
        name: trimmed,
        ...(rootPath.trim() ? { rootPath: rootPath.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
      },
      {
        onSuccess: (project) => {
          onDone();
          navigate(`/projects/${project.id}`);
        },
      },
    );
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <FormField id="p-name" label="Name">
        <Input id="p-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus required maxLength={200} />
      </FormField>
      <FormField id="p-root" label="Root path">
        <Input
          id="p-root"
          value={rootPath}
          onChange={(e) => setRootPath(e.target.value)}
          placeholder="C:\code\my-project"
          maxLength={1000}
        />
      </FormField>
      <FormField id="p-desc" label="Description">
        <Textarea
          id="p-desc"
          rows={3}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={5000}
        />
      </FormField>
      <MutationError error={create.error} />
      <div className="flex justify-end gap-2">
        <Button onClick={onDone}>Cancel</Button>
        <Button type="submit" variant="primary" disabled={create.isPending || !name.trim()}>
          {create.isPending ? 'Creating...' : 'Create project'}
        </Button>
      </div>
    </form>
  );
}
