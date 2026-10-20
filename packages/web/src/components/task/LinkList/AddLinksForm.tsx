import type { Links } from '@awm/shared';
import { type FormEvent, useState } from 'react';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Label } from '@/components/ui/Label';
import { Textarea } from '@/components/ui/Textarea';
import { type LinkInput, parseLinkInput } from '@/lib/links/links';

const BUTTON_LABEL: Record<keyof Links | 'all', string> = {
  all: 'Add links',
  files: 'Add files',
  commits: 'Add commits',
};

/**
 * "Add links" button that opens a files / commits form (one per line); the SHAs are checked before submit. With `kind`
 * the form has only that field ("Add files" / "Add commits"). With `withPrs` (a task, not a subtask) it also takes pull
 * request URLs, next to the commits, checked like the server's `PrUrlSchema`.
 */
export function AddLinksForm({
  onAdd,
  idPrefix,
  kind,
  withPrs = false,
  buttonLabel,
}: {
  onAdd: (links: LinkInput) => Promise<unknown>;
  idPrefix: string;
  kind?: keyof Links;
  withPrs?: boolean;
  /** Label of the closed disclosure button (default per kind). */
  buttonLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState('');
  const [commits, setCommits] = useState('');
  const [prs, setPrs] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [pending, setPending] = useState(false);
  const showPrs = withPrs && kind !== 'files';
  const parsed = parseLinkInput(files, commits, showPrs ? prs : '');
  const empty =
    !!parsed.links && parsed.links.files.length + parsed.links.commits.length + parsed.links.prs.length === 0;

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
      setPrs('');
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

  if (!open) return <Button onClick={() => setOpen(true)}>{buttonLabel ?? BUTTON_LABEL[kind ?? 'all']}</Button>;
  return (
    <form onSubmit={(e) => void submit(e)} className="space-y-2">
      {kind !== 'commits' && (
        <div>
          <Label htmlFor={`${idPrefix}-files`}>Files (one path per line, repo-relative)</Label>
          <Textarea
            id={`${idPrefix}-files`}
            className="font-mono"
            rows={3}
            value={files}
            autoFocus
            onChange={(e) => setFiles(e.target.value)}
          />
        </div>
      )}
      {kind !== 'files' && (
        <div>
          <Label htmlFor={`${idPrefix}-commits`}>Commits (one SHA per line)</Label>
          <Textarea
            id={`${idPrefix}-commits`}
            className="font-mono"
            rows={kind === 'commits' ? 3 : 2}
            value={commits}
            autoFocus={kind === 'commits'}
            onChange={(e) => setCommits(e.target.value)}
          />
        </div>
      )}
      {showPrs && (
        <div>
          <Label htmlFor={`${idPrefix}-prs`}>Pull requests (one URL per line)</Label>
          <Textarea
            id={`${idPrefix}-prs`}
            className="font-mono"
            rows={2}
            value={prs}
            onChange={(e) => setPrs(e.target.value)}
          />
        </div>
      )}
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
