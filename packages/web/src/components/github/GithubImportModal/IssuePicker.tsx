import { useMemo, useState } from 'react';
import type { Project } from '@awm/shared';
import { ApiError } from '@/api/client';
import { useGithubIssues, useImportGithubIssues } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { GITHUB_SETUP_HINT, labelsParam } from '@/lib/github';
import { btn, btnPrimary, input, label, mutedText } from '@/lib/ui';
import { ImportResult } from './ImportResult';
import { IssueRow } from './IssueRow';

type StateFilter = 'open' | 'closed' | 'all';

export function IssuePicker({ project, repo, onChangeRepo }: { project: Project; repo: string; onChangeRepo: () => void }) {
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
        <a href={`https://github.com/${repo}`} target="_blank" rel="noopener noreferrer" className="font-mono text-accent-text hover:underline">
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
        <p className="text-sm text-red-text">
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
          <ul className="max-h-[50vh] divide-y divide-divider overflow-y-auto rounded-ctl border border-line">
            {issues.data!.map((issue) => (
              <IssueRow key={issue.number} projectId={project.id} issue={issue} checked={selected.has(issue.number)} onToggle={(on) => toggle(issue.number, on)} />
            ))}
          </ul>
        </>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          {importIssues.data && <ImportResult result={importIssues.data} />}
          {importIssues.error && (
            <p className="text-sm text-red-text">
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
