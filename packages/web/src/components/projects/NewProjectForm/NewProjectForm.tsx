import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { useCreateProject } from '@/api/queries';
import { btn, btnPrimary, input, label } from '@/lib/ui';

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
      <div>
        <label className={label} htmlFor="p-name">
          Name
        </label>
        <input
          id="p-name"
          className={input}
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoFocus
          required
          maxLength={200}
        />
      </div>
      <div>
        <label className={label} htmlFor="p-root">
          Root path
        </label>
        <input
          id="p-root"
          className={input}
          value={rootPath}
          onChange={(e) => setRootPath(e.target.value)}
          placeholder="C:\code\my-project"
          maxLength={1000}
        />
      </div>
      <div>
        <label className={label} htmlFor="p-desc">
          Description
        </label>
        <textarea
          id="p-desc"
          className={input}
          rows={3}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={5000}
        />
      </div>
      {create.error && <p className="text-sm text-red-text">{create.error.message}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className={btn} onClick={onDone}>
          Cancel
        </button>
        <button type="submit" className={btnPrimary} disabled={create.isPending || !name.trim()}>
          {create.isPending ? 'Creating...' : 'Create project'}
        </button>
      </div>
    </form>
  );
}
