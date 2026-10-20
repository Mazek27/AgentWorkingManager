import type { ImportIssue, ImportResult } from '@awm/shared';
import { StatusBadge } from '@/components/common/StatusBadge';
import { LabelChip } from '@/components/labels/LabelChip';
import { Badge } from '@/components/ui/Badge';
import { Checkbox } from '@/components/ui/Checkbox';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { Label } from '@/components/ui/Label';
import { assigneesText, capIssues, describeCounts, issueText } from '@/lib/projects/importExport';

const ISSUE_CAP = 10;

function IssueList({
  title,
  tone,
  items,
  total,
}: {
  title: string;
  tone: 'red' | 'amber';
  items: ImportIssue[];
  total: number;
}) {
  if (total === 0) return null;
  const { shown, more } = capIssues(items, total, ISSUE_CAP);
  return (
    <div className="space-y-1">
      <Eyebrow as="span">
        {title} ({total})
      </Eyebrow>
      <ul className={`list-disc space-y-0.5 pl-5 text-[13px] ${tone === 'red' ? 'text-red-text' : 'text-fg-body'}`}>
        {shown.map((i, n) => (
          <li key={n}>{issueText(i)}</li>
        ))}
      </ul>
      {more > 0 && <p className="text-xs text-muted">and {more} more</p>}
    </div>
  );
}

/** Dry-run result: counts, new labels / milestones, duplicates option, warnings, errors and the first 20 tasks. */
export function ImportPreview({
  result,
  skipDuplicateTitles,
  onSkipDuplicateTitles,
  stale = false,
}: {
  result: ImportResult;
  skipDuplicateTitles: boolean;
  onSkipDuplicateTitles: (skip: boolean) => void;
  /** A newer preview is being fetched. */
  stale?: boolean;
}) {
  const c = result.counts;
  return (
    <div className={`space-y-4 ${stale ? 'opacity-60' : ''}`} aria-busy={stale}>
      <p className="text-sm">
        {result.ok ? (
          <>
            Ready to import <strong>{describeCounts(result)}</strong> from {c.rows} rows.
          </>
        ) : (
          <span className="text-red-text">Nothing will be imported until the errors below are fixed.</span>
        )}
      </p>

      {(c.assigneesMapped ?? 0) > 0 && (
        <p className="text-[13px] text-fg-body">{assigneesText(c.assigneesMapped ?? 0, result.dryRun)}</p>
      )}

      {(c.labelsNew.length > 0 || c.milestonesNew.length > 0) && (
        <div className="space-y-1.5">
          {c.labelsNew.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted">New labels</span>
              {c.labelsNew.map((l) => (
                <LabelChip key={l.name} label={l} />
              ))}
            </div>
          )}
          {c.milestonesNew.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted">New milestones</span>
              {c.milestonesNew.map((m) => (
                <Badge key={m}>{m}</Badge>
              ))}
            </div>
          )}
        </div>
      )}

      {(c.duplicateTitles > 0 || skipDuplicateTitles) && (
        <div className="space-y-1">
          <p className="text-[13px] text-fg-body">
            {c.duplicateTitles} {c.duplicateTitles === 1 ? 'task has a title' : 'tasks have titles'} that already exist
            in this project.
          </p>
          <Label variant="inline">
            <Checkbox
              checked={skipDuplicateTitles}
              onCheckedChange={(v) => onSkipDuplicateTitles(v === true)}
              aria-label="Skip tasks whose title already exists"
            />
            Skip tasks whose title already exists
          </Label>
        </div>
      )}

      <IssueList title="Errors" tone="red" items={result.errors} total={result.errorCount} />
      <IssueList title="Warnings" tone="amber" items={result.warnings} total={result.warningCount} />

      {result.sample.length > 0 && (
        <div className="space-y-1.5">
          <Eyebrow as="span">
            First {result.sample.length} of {c.tasks} tasks
          </Eyebrow>
          <div className="overflow-x-auto rounded-ctl border border-line">
            <table className="w-full min-w-[30rem] text-left text-[13px]">
              <thead className="bg-bg text-xs text-muted">
                <tr>
                  <th className="px-3 py-1.5 font-medium">Title</th>
                  <th className="px-3 py-1.5 font-medium">Status</th>
                  <th className="px-3 py-1.5 font-medium">Priority</th>
                  <th className="px-3 py-1.5 font-medium">Labels</th>
                  <th className="px-3 py-1.5 font-medium">Milestone</th>
                </tr>
              </thead>
              <tbody>
                {result.sample.map((t, i) => (
                  <tr key={i} className="border-t border-line align-top">
                    <td className="max-w-[18rem] truncate px-3 py-1.5">
                      {t.title}
                      {t.subtasks > 0 && <span className="ml-1.5 text-xs text-muted">+{t.subtasks} subtasks</span>}
                    </td>
                    <td className="px-3 py-1.5">
                      <StatusBadge status={t.status} />
                    </td>
                    <td className="px-3 py-1.5 uppercase text-muted">{t.priority}</td>
                    <td className="max-w-[10rem] truncate px-3 py-1.5 text-muted">{t.labels.join(', ')}</td>
                    <td className="max-w-[10rem] truncate px-3 py-1.5 text-muted">{t.milestone ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
