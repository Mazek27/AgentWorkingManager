import { effectiveGithubRepo, type Project } from '@awm/shared';
import { useState } from 'react';
import { Loading } from '@/components/common/Loading';
import { RepoForm } from '@/components/github/RepoForm';
import { useFreshGithubStatus } from '@/components/github/useFreshGithubStatus';
import { githubUnavailableReason } from '@/lib/links/github';
import { IssuePicker } from './IssuePicker';

/** The import dialog's body: the unavailable reason, the repository editor (no repository yet / "Change"), the picker. */
export function ImportBody({ project }: { project: Project }) {
  const status = useFreshGithubStatus();
  const [editingRepo, setEditingRepo] = useState(false);
  const repo = effectiveGithubRepo(project);

  if (status.isPending) return <Loading />;
  const unavailable = status.error ? status.error.message : githubUnavailableReason(status.data);
  return (
    <div className="space-y-3">
      {unavailable && <p className="rounded-ctl bg-amber-chip px-3 py-2 text-sm text-amber-text">{unavailable}</p>}
      {!repo || editingRepo ? (
        <RepoForm project={project} onDone={repo ? () => setEditingRepo(false) : undefined} />
      ) : (
        !unavailable && (
          <IssuePicker key={repo} project={project} repo={repo} onChangeRepo={() => setEditingRepo(true)} />
        )
      )}
    </div>
  );
}
