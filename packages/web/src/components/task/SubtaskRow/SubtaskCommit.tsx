import { Tip } from '@/components/ui/Tooltip';
import { commitHref, shortSha } from '@/lib/links';

/** The latest linked commit of a subtask as a short SHA (a link when the repo URL is known); nothing without one. */
export function SubtaskCommit({ commits, repoUrl }: { commits: readonly string[]; repoUrl: string | null | undefined }) {
  const last = commits[commits.length - 1];
  if (!last) return null;
  const url = commitHref(last, repoUrl);
  if (!url) {
    return (
      <Tip content={last}>
        <span className="font-mono text-xs text-muted">{shortSha(last)}</span>
      </Tip>
    );
  }
  return (
    <Tip content={commits.length > 1 ? `${commits.length} commits (latest ${last})` : last}>
      <a href={url} target="_blank" rel="noreferrer noopener" className="font-mono text-xs text-accent-text hover:underline">
        {shortSha(last)}
      </a>
    </Tip>
  );
}
