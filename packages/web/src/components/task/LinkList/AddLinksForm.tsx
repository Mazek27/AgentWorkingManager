import { useState, type FormEvent } from 'react';
import type { Links } from '@awm/shared';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Label } from '@/components/ui/Label';
import { Textarea } from '@/components/ui/Textarea';
import { parseLinkInput } from '@/lib/links';

/** "Add links" button that opens a files / commits form (one per line); the SHAs are checked before submit. */
export function AddLinksForm({ onAdd, idPrefix }: { onAdd: (links: Links) => Promise<unknown>; idPrefix: string }) {
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState('');
  const [commits, setCommits] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [pending, setPending] = useState(false);
  const parsed = parseLinkInput(files, commits);
  const empty = !!parsed.links && parsed.links.files.length + parsed.links.commits.length === 0;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (parsed.error !== null) {
      setError(parsed.error);
      return;
    }
    if (empty) return;
    setPending(true);
    setError(null);
    try {
      await onAdd(parsed.links);
      setFiles('');
      setCommits('');
      setOpen(false);
    } catch (err) {
      setError(err);
    } finally {
      setPending(false);
    }
  };
  const cancel = () => {
    setOpen(false);
    setError(null);
  };

  if (!open) return <Button onClick={() => setOpen(true)}>Add links</Button>;
  return (
    <form onSubmit={(e) => void submit(e)} className="space-y-2">
      <div>
        <Label htmlFor={`${idPrefix}-files`}>Files (one path per line, repo-relative)</Label>
        <Textarea id={`${idPrefix}-files`} className="font-mono" rows={3} value={files} autoFocus onChange={(e) => setFiles(e.target.value)} />
      </div>
      <div>
        <Label htmlFor={`${idPrefix}-commits`}>Commits (one SHA per line)</Label>
        <Textarea id={`${idPrefix}-commits`} className="font-mono" rows={2} value={commits} onChange={(e) => setCommits(e.target.value)} />
      </div>
      <MutationError error={error} />
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={pending || empty}>
          {pending ? 'Adding...' : 'Add'}
        </Button>
        <Button onClick={cancel}>Cancel</Button>
      </div>
    </form>
  );
}
