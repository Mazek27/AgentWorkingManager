import { useState, type FormEvent } from 'react';
import type { Links } from '@awm/shared';
import { splitLines } from '@/lib/format';
import { SHA_RE } from '@/lib/links';
import { btn, btnPrimary, input, label } from '@/lib/ui';

export function AddLinksForm({ onAdd, idPrefix }: { onAdd: (links: Links) => Promise<unknown>; idPrefix: string }) {
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState('');
  const [commits, setCommits] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const f = splitLines(files);
    const c = splitLines(commits);
    const bad = c.filter((s) => !SHA_RE.test(s));
    if (bad.length > 0) {
      setError(`Not a commit SHA (7-40 hex chars): ${bad.join(', ')}`);
      return;
    }
    if (f.length + c.length === 0) return;
    setPending(true);
    setError(null);
    try {
      await onAdd({ files: f, commits: c });
      setFiles('');
      setCommits('');
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  if (!open) {
    return (
      <button type="button" className={btn} onClick={() => setOpen(true)}>
        Add links
      </button>
    );
  }
  return (
    <form onSubmit={(e) => void submit(e)} className="space-y-2">
      <div>
        <label className={label} htmlFor={`${idPrefix}-files`}>
          Files (one path per line, repo-relative)
        </label>
        <textarea
          id={`${idPrefix}-files`}
          className={`${input} font-mono`}
          rows={3}
          value={files}
          autoFocus
          onChange={(e) => setFiles(e.target.value)}
        />
      </div>
      <div>
        <label className={label} htmlFor={`${idPrefix}-commits`}>
          Commits (one SHA per line)
        </label>
        <textarea
          id={`${idPrefix}-commits`}
          className={`${input} font-mono`}
          rows={2}
          value={commits}
          onChange={(e) => setCommits(e.target.value)}
        />
      </div>
      {error && <p className="text-sm text-red-text">{error}</p>}
      <div className="flex gap-2">
        <button
          type="submit"
          className={btnPrimary}
          disabled={pending || splitLines(files).length + splitLines(commits).length === 0}
        >
          {pending ? 'Adding...' : 'Add'}
        </button>
        <button
          type="button"
          className={btn}
          onClick={() => {
            setOpen(false);
            setError(null);
          }}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
