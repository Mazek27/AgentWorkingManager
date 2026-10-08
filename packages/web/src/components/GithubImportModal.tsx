import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { effectiveGithubRepo } from '@awm/shared';
import type { GithubIssueSummary, ImportGithubIssuesResult, Project } from '@awm/shared';
import { ApiError } from '../api/client';
import { useGithubIssues, useGithubStatus, useImportGithubIssues, useUpdateProject } from '../api/queries';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { GITHUB_SETUP_HINT, githubUnavailableReason, importResultText, labelsParam, parseRepoInput } from '../lib/github';
import { btn, btnPrimary, input, label, mutedText } from '../lib/ui';
import { Loading } from './EmptyState';
import { Modal } from './Modal';

type StateFilter = 'open' | 'closed' | 'all';

/** `owner/repo` input (Enter saves); also accepts a pasted github.com URL. */
function RepoForm({ project, onDone }: { project: Project; onDone?: () => void }) {
  const update = useUpdateProject();
  const [value, setValue] = useState(project.githubRepo ?? effectiveGithubRepo(project) ?? '');
  const repo = parseRepoInput(value);
  const save = () => {
    if (!repo) return;
    update.mutate({ id: project.id, patch: { githubRepo: repo } }, { onSuccess: () => onDone?.() });
  };
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <label className={label} htmlFor="github-repo">
        GitHub repository
      </label>
      <div className="flex gap-2">
        <input
          id="github-repo"
          className={`${input} font-mono`}
          placeholder="owner/repo"
          value={value}
          autoFocus
          maxLength={200}
          onChange={(e) => setValue(e.target.value)}
        />
        <button type="submit" className={btnPrimary} disabled={!repo || update.isPending}>
          {update.isPending ? 'Saving...' : 'Save'}
        </button>
        {onDone && (
          <button type="button" className={btn} onClick={onDone}>
            Cancel
          </button>
        )}
      </div>
      {value.trim() !== '' && !repo && <p className="text-xs text-red-600 dark:text-red-400">Expected owner/repo</p>}
      {update.error && <p className="text-xs text-red-600 dark:text-red-400">{update.error.message}</p>}
    </form>
  );
}

function IssueRow({
  projectId,
  issue,
  checked,
  onToggle,
}: {
  projectId: string;
  issue: GithubIssueSummary;
  checked: boolean;
  onToggle: (checked: boolean) => void;
}) {
  const linked = issue.taskId !== null;
  return (
    <li className="flex items-start gap-2 px-3 py-1.5 text-sm">
      <input
        type="checkbox"
        className="mt-1"
        aria-label={`Import #${issue.number}`}
        checked={linked || checked}
        disabled={linked}
        onChange={(e) => onToggle(e.target.checked)}
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <a href={issue.url} target="_blank" rel="noopener noreferrer" className="font-mono text-xs text-blue-700 hover:underline dark:text-blue-400">
            #{issue.number}
          </a>
          <span className={`break-words ${linked ? mutedText : ''}`}>{issue.title}</span>
          {issue.state === 'closed' && <span className={`text-xs ${mutedText}`}>(closed)</span>}
        </div>
        {issue.labels.length > 0 && (
          <div className="mt-0.5 flex flex-wrap gap-1">
            {issue.labels.map((l) => (
              <span key={l} className="rounded-full bg-slate-100 px-1.5 text-xs text-slate-600 dark:bg-zinc-800 dark:text-zinc-300">
                {l}
              </span>
            ))}
          </div>
        )}
      </div>
      {issue.taskId && (
        <Link to={`/projects/${projectId}/tasks/${issue.taskId}`} className="shrink-0 text-xs text-blue-700 hover:underline dark:text-blue-400">
          → task
        </Link>
      )}
    </li>
  );
}

function ResultLine({ result }: { result: ImportGithubIssuesResult }) {
  return (
    <div className="text-sm" role="status">
      <p>{importResultText(result)}</p>
      {result.errors.length > 0 && (
        <ul className="mt-1 list-disc pl-5 text-xs text-red-600 dark:text-red-400">
          {result.errors.map((e) => (
            <li key={e.number}>
              #{e.number}: {e.error}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function IssuePicker({ project, repo, onChangeRepo }: { project: Project; repo: string; onChangeRepo: () => void }) {
  const [state, setState] = useState<StateFilter>('open');
  const [labels, setLabels] = useState('');
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const settledLabels = useDebouncedValue(labelsParam(labels), 400);
  const search = useMemo(() => {
    const q = new URLSearchParams({ state, limit: '100' });
    if (settledLabels) q.set('labels', settledLabels);
    return q.toString();
  }, [state, settledLabels]);
  const issues = useGithubIssues(project.id, search, true);
  const importIssues = useImportGithubIssues(project.id);
  const selectable = (issues.data ?? []).filter((i) => i.taskId === null);
  const chosen = selectable.filter((i) => selected.has(i.number)).map((i) => i.number);

  const toggle = (n: number, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(n);
      else next.delete(n);
      return next;
    });

  const error = issues.error;
  return (
    <div className="space-y-3">
      <p className="flex flex-wrap items-center gap-2 text-sm">
        <span className={mutedText}>Repository:</span>
        <a href={`https://github.com/${repo}`} target="_blank" rel="noopener noreferrer" className="font-mono text-blue-700 hover:underline dark:text-blue-400">
          {repo}
        </a>
        <button type="button" className={`text-xs underline-offset-2 hover:underline ${mutedText}`} onClick={onChangeRepo}>
          Change
        </button>
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <div>
          <label className={label} htmlFor="github-state">
            State
          </label>
          <select id="github-state" className={`${input} w-auto`} value={state} onChange={(e) => setState(e.target.value as StateFilter)}>
            <option value="open">Open</option>
            <option value="closed">Closed</option>
            <option value="all">All</option>
          </select>
        </div>
        <div className="min-w-[10rem] flex-1">
          <label className={label} htmlFor="github-labels">
            Labels (comma-separated, all must match)
          </label>
          <input id="github-labels" className={input} value={labels} placeholder="bug, p1" onChange={(e) => setLabels(e.target.value)} />
        </div>
        <button type="button" className={btn} disabled={issues.isFetching} onClick={() => void issues.refetch()}>
          {issues.isFetching ? 'Loading...' : 'Refresh'}
        </button>
      </div>

      {error ? (
        <p className="text-sm text-red-600 dark:text-red-400">
          {error instanceof ApiError && error.status === 503 ? GITHUB_SETUP_HINT : error.message}
        </p>
      ) : issues.isPending ? (
        <Loading />
      ) : (issues.data ?? []).length === 0 ? (
        <p className={`text-sm ${mutedText}`}>No issues match.</p>
      ) : (
        <>
          <div className="flex items-center justify-between gap-2 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={selectable.length > 0 && chosen.length === selectable.length}
                disabled={selectable.length === 0}
                onChange={(e) => setSelected(e.target.checked ? new Set(selectable.map((i) => i.number)) : new Set())}
              />
              Select all
            </label>
            <span className={`text-xs ${mutedText}`}>
              {issues.data!.length} issue{issues.data!.length === 1 ? '' : 's'}, {issues.data!.length - selectable.length} imported
            </span>
          </div>
          <ul className="max-h-[50vh] divide-y divide-slate-100 overflow-y-auto rounded-md border border-slate-200 dark:divide-zinc-800 dark:border-zinc-800">
            {issues.data!.map((issue) => (
              <IssueRow key={issue.number} projectId={project.id} issue={issue} checked={selected.has(issue.number)} onToggle={(on) => toggle(issue.number, on)} />
            ))}
          </ul>
        </>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          {importIssues.data && <ResultLine result={importIssues.data} />}
          {importIssues.error && (
            <p className="text-sm text-red-600 dark:text-red-400">
              {importIssues.error instanceof ApiError && importIssues.error.status === 503 ? GITHUB_SETUP_HINT : importIssues.error.message}
            </p>
          )}
        </div>
        <button
          type="button"
          className={btnPrimary}
          disabled={chosen.length === 0 || importIssues.isPending}
          onClick={() => importIssues.mutate({ numbers: chosen }, { onSuccess: () => setSelected(new Set()) })}
        >
          {importIssues.isPending ? 'Importing...' : `Import selected (${chosen.length})`}
        </button>
      </div>
    </div>
  );
}

function ImportBody({ project }: { project: Project }) {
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
      {unavailable && <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">{unavailable}</p>}
      {!repo || editingRepo ? (
        <RepoForm project={project} {...(repo ? { onDone: () => setEditingRepo(false) } : {})} />
      ) : (
        !unavailable && <IssuePicker key={repo} project={project} repo={repo} onChangeRepo={() => setEditingRepo(true)} />
      )}
    </div>
  );
}

/** Pick issues of the project's GitHub repository and import them as tasks (already imported ones are disabled). */
export function GithubImportModal({ project, open, onClose }: { project: Project; open: boolean; onClose: () => void }) {
  return (
    <Modal open={open} onClose={onClose} title="Import from GitHub" wide>
      {open && <ImportBody project={project} />}
    </Modal>
  );
}
