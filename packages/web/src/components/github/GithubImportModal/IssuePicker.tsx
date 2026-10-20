import type { Project } from '@awm/shared';
import { useMemo, useState } from 'react';
import { useGithubIssues, useImportGithubIssues } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { countLabel } from '@/lib/format';
import { GITHUB_SETUP_HINT, labelsParam } from '@/lib/links/github';
import { ImportResult } from './ImportResult';
import { IssueFilters, type IssueStateFilter } from './IssueFilters';
import { IssueRow } from './IssueRow';

/** Issue list of the repository (filters, select all, one checkbox per issue) and "Import selected (N)". */
export function IssuePicker({
  project,
  repo,
  onChangeRepo,
}: {
  project: Project;
  repo: string;
  onChangeRepo: () => void;
}) {
  const [state, setState] = useState<IssueStateFilter>('open');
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
  const all = issues.data ?? [];
  const selectable = all.filter((i) => i.taskId === null);
  const chosen = selectable.filter((i) => selected.has(i.number)).map((i) => i.number);

  const toggle = (n: number, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(n);
      else next.delete(n);
      return next;
    });

  return (
    <div className="space-y-3">
      <p className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted">Repository:</span>
        <a
          href={`https://github.com/${repo}`}
          target="_blank"
          rel="noopener noreferrer"
          className="font-mono text-accent-text hover:underline"
        >
          {repo}
        </a>
        <button type="button" className="text-xs text-muted underline-offset-2 hover:underline" onClick={onChangeRepo}>
          Change
        </button>
      </p>
      <IssueFilters
        state={state}
        onStateChange={setState}
        labels={labels}
        onLabelsChange={setLabels}
        fetching={issues.isFetching}
        onRefresh={() => void issues.refetch()}
      />

      {issues.error ? (
        <MutationError error={issues.error} unavailable={GITHUB_SETUP_HINT} />
      ) : issues.isPending ? (
        <Loading />
      ) : all.length === 0 ? (
        <p className="text-sm text-muted">No issues match.</p>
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
            <span className="text-xs text-muted">
              {countLabel(all.length, 'issue')}, {all.length - selectable.length} imported
            </span>
          </div>
          <ul className="max-h-[50vh] divide-y divide-divider overflow-y-auto rounded-ctl border border-line">
            {all.map((issue) => (
              <IssueRow
                key={issue.number}
                projectId={project.id}
                issue={issue}
                checked={selected.has(issue.number)}
                onToggle={(on) => toggle(issue.number, on)}
              />
            ))}
          </ul>
        </>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          {importIssues.data && <ImportResult result={importIssues.data} />}
          <MutationError error={importIssues.error} unavailable={GITHUB_SETUP_HINT} />
        </div>
        <Button
          variant="primary"
          disabled={chosen.length === 0 || importIssues.isPending}
          onClick={() => importIssues.mutate({ numbers: chosen }, { onSuccess: () => setSelected(new Set()) })}
        >
          {importIssues.isPending ? 'Importing...' : `Import selected (${chosen.length})`}
        </Button>
      </div>
    </div>
  );
}
