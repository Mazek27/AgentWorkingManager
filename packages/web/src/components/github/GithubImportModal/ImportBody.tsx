import { effectiveGithubRepo, type Project } from '@awm/shared';
import { useEffect, useState } from 'react';
import { useGithubStatus } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { RepoForm } from '@/components/github/RepoForm';
import { githubUnavailableReason } from '@/lib/github';
import { IssuePicker } from './IssuePicker';

export function ImportBody({ project }: { project: Project }) {
  const status = useGithubStatus();
  const { refetch } = status;
  // The status is cached forever; check again whenever the dialog opens (e.g. after `gh auth login`).
  useEffect(() => {
    void refetch();
  }, [refetch]);
  const [editingRepo, setEditingRepo] = useState(false);
  const repo = effectiveGithubRepo(project);

  if (status.isPending) return <Loading />;
  const unavailable = status.error ? status.error.message : githubUnavailableReason(status.data);
  return (
    <div className="space-y-3">
      {unavailable && <p className="rounded-ctl bg-amber-chip px-3 py-2 text-sm text-amber-text">{unavailable}</p>}
      {!repo || editingRepo ? (
        <RepoForm project={project} {...(repo ? { onDone: () => setEditingRepo(false) } : {})} />
      ) : (
        !unavailable && <IssuePicker key={repo} project={project} repo={repo} onChangeRepo={() => setEditingRepo(true)} />
      )}
    </div>
  );
}
