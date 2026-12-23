import type { CheckKind, TaskCheck, TaskDetail } from '@awm/shared';
import { useFlakyTests } from '@/api/queries';
import { RelativeTime } from '@/components/common/RelativeTime';
import { FlakyTestsList } from '@/components/task/FlakyTestsList';
import { TaskSection } from '@/components/task/TaskSection';
import { Badge } from '@/components/ui/Badge';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import { useTick } from '@/hooks/useTick';

const KIND_LABELS: Record<CheckKind, string> = { test: 'test', lint: 'lint', typecheck: 'typecheck', check: 'check' };
/** Failures and retried passes shown per check; the rest is summarised as "+N more". */
export const CHECK_LIST_CAP = 20;
const MESSAGE_CAP = 600;

/** `850 ms` / `12.3 s` / `2m 05s`. */
export function checkDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)}m ${String(Math.floor((ms % 60_000) / 1000)).padStart(2, '0')}s`;
}

function CheckRow({ check, subtaskTitle, now }: { check: TaskCheck; subtaskTitle?: string; now: number }) {
  const failed = check.status === 'failed';
  const failures = check.failures.slice(0, CHECK_LIST_CAP);
  const retried = check.retriedPass.slice(0, CHECK_LIST_CAP);
  const hasDetail = check.failures.length > 0 || check.retriedPass.length > 0;
  const summary = (
    <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      <Badge tone="neutral" mono ring>
        {KIND_LABELS[check.kind]}
      </Badge>
      <Badge tone={failed ? 'red' : 'green'} semantic dot={failed ? 'red' : 'green'}>
        {failed ? 'failed' : 'passed'}
      </Badge>
      <Tip content={check.command}>
        <span className="min-w-0 max-w-[min(24rem,100%)] truncate font-mono text-xs">{check.command}</span>
      </Tip>
      {check.durationMs !== null && <span className="text-xs text-muted">{checkDuration(check.durationMs)}</span>}
      {check.total !== null && <span className="text-xs text-muted">{check.total} total</span>}
      {check.failures.length > 0 && <span className="text-xs text-red-text">{check.failures.length} failing</span>}
      {check.retriedPass.length > 0 && <Badge tone="amber">flaky ×{check.retriedPass.length}</Badge>}
      {subtaskTitle && <span className="min-w-0 max-w-full truncate text-xs text-muted">{subtaskTitle}</span>}
      <RelativeTime iso={check.createdAt} now={now} />
    </span>
  );
  if (!hasDetail) return <li className="py-1">{summary}</li>;
  return (
    <li className="py-1">
      <details className="group">
        {/* Own chevron: the list marker drops to a line of its own when the row is wider than the space beside it. */}
        <summary className="flex cursor-pointer list-none items-start gap-1.5 rounded-seg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent [&::-webkit-details-marker]:hidden">
          <Icon name="chevron-down" className="mt-[3px] size-3.5 shrink-0 -rotate-90 text-muted group-open:rotate-0" />
          {summary}
        </summary>
        <div className="mt-1.5 flex flex-col gap-2 pl-5">
          {failures.length > 0 && (
            <ul className="flex flex-col gap-1.5" aria-label="Failures">
              {failures.map((f, i) => (
                <li key={`${f.file ?? ''}-${f.name}-${i}`} className="text-xs">
                  <span className="wrap-anywhere font-mono text-red-text">
                    {f.file ? `${f.file} › ` : ''}
                    {f.name}
                  </span>
                  {f.message && (
                    <pre className="mt-0.5 whitespace-pre-wrap wrap-anywhere font-mono text-muted">
                      {f.message.slice(0, MESSAGE_CAP)}
                    </pre>
                  )}
                </li>
              ))}
              {check.failures.length > CHECK_LIST_CAP && (
                <li className="text-xs text-muted">+{check.failures.length - CHECK_LIST_CAP} more</li>
              )}
            </ul>
          )}
          {retried.length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-amber-text">Passed on retry (flaky)</span>
              <ul className="flex flex-col gap-1" aria-label="Passed on retry">
                {retried.map((r, i) => (
                  <li key={`${r.file}-${r.name}-${i}`} className="wrap-anywhere font-mono text-xs">
                    {r.file} › {r.name}
                  </li>
                ))}
                {check.retriedPass.length > CHECK_LIST_CAP && (
                  <li className="text-xs text-muted">+{check.retriedPass.length - CHECK_LIST_CAP} more</li>
                )}
              </ul>
            </div>
          )}
        </div>
      </details>
    </li>
  );
}

/**
 * The task's reported checks (`TaskDetail.checks`, newest first): kind, result, command, duration, totals, the
 * failures and the tests that passed only on retry (expandable), plus the project's flaky tests this task touched
 * (fetched only when some check has retried passes). Renders nothing without checks.
 */
export function ChecksSection({ task }: { task: Pick<TaskDetail, 'id' | 'projectId' | 'subtasks' | 'checks'> }) {
  const now = useTick();
  const checks = task.checks ?? [];
  const hasRetried = checks.some((c) => c.retriedPass.length > 0);
  const flaky = useFlakyTests(task.projectId, hasRetried);
  if (checks.length === 0) return null;
  const titles = new Map(task.subtasks.map((s) => [s.id, s.title]));
  return (
    <TaskSection headingId="checks-heading" title="Checks">
      <ul className="flex flex-col divide-y divide-line">
        {checks.map((c) => (
          <CheckRow key={c.id} check={c} subtaskTitle={c.subtaskId ? titles.get(c.subtaskId) : undefined} now={now} />
        ))}
      </ul>
      {hasRetried && flaky.data && <FlakyTestsList tests={flaky.data} taskId={task.id} />}
    </TaskSection>
  );
}
