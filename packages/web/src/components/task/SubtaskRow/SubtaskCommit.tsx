import { LinkAnchor } from '@/components/task/LinkAnchor';
import { commitLink, shortSha } from '@/lib/links/links';
import type { LinkProject } from '@/lib/links/links';

/**
 * The latest linked commit of a subtask as a short SHA (a link to the repository host when the project has a
 * Repository URL or GitHub repo; else plain text whose tooltip says how to get the link); nothing without one.
 */
export function SubtaskCommit({ commits, project }: { commits: readonly string[]; project: LinkProject | undefined }) {
  const last = commits[commits.length - 1];
  if (!last) return null;
  const { href, reason } = commitLink(last, project);
  return (
    <LinkAnchor
      href={href}
      reason={reason}
      tip={commits.length > 1 && href ? `${commits.length} commits (latest ${last})` : last}
      className="font-mono text-xs"
      linkClassName="text-accent-text hover:underline"
    >
      {shortSha(last)}
    </LinkAnchor>
  );
}
