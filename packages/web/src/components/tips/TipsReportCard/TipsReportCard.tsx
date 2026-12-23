import type { TipsItem, TipsReport } from '@awm/shared';
import { Link } from 'react-router';
import { SectionCard } from '@/components/common/SectionCard';
import { Badge } from '@/components/ui/Badge';
import { projectHref, taskPath } from '@/lib/nav/hrefs';

const TOTALS: ReadonlyArray<{ key: keyof TipsReport['data']['totals']; label: string }> = [
  { key: 'checks', label: 'checks' },
  { key: 'checkFailures', label: 'check failures' },
  { key: 'flakyTests', label: 'flaky tests' },
  { key: 'retros', label: 'retros' },
  { key: 'warnings', label: 'warnings' },
];

export function TipsItemRow({
  item,
  fallbackProjectId,
  projectNames,
}: {
  item: TipsItem;
  fallbackProjectId: string | null;
  projectNames: ReadonlyMap<string, string>;
}) {
  const projectId = item.projectId ?? fallbackProjectId;
  return (
    <li className="flex flex-col gap-0.5 py-1.5 wrap-anywhere">
      <div className="flex flex-wrap items-center gap-2">
        {item.projectId && (
          <Link to={projectHref(item.projectId)} className="text-xs text-muted hover:underline">
            {projectNames.get(item.projectId) ?? item.projectId}
          </Link>
        )}
        <span className="min-w-0 text-sm">{item.label}</span>
        <Badge tone="neutral" mono ring>
          {item.count}
        </Badge>
      </div>
      {item.detail && <p className="text-xs text-muted">{item.detail}</p>}
      {projectId && item.taskIds && item.taskIds.length > 0 && (
        <p className="flex flex-wrap gap-x-2 text-xs">
          {item.taskIds.map((id) => (
            <Link key={id} to={taskPath(projectId, id)} className="font-mono text-muted hover:underline">
              #{id}
            </Link>
          ))}
        </p>
      )}
    </li>
  );
}

/**
 * One daily Features tips report: the day as heading, the totals as small chips, then a block per section with its
 * items (label, count, detail, task links). In the all-projects report each item names its project.
 */
export function TipsReportCard({
  report,
  projectNames = new Map(),
}: {
  report: TipsReport;
  projectNames?: ReadonlyMap<string, string>;
}) {
  const { totals, sections } = report.data;
  return (
    <SectionCard
      id={`tips-${report.projectId ?? 'global'}-${report.day}`}
      title={report.day}
      meta={<span className="text-xs text-muted">{report.projectId ? 'project report' : 'all projects'}</span>}
    >
      <div className="flex flex-wrap gap-1.5">
        {TOTALS.map(({ key, label }) => (
          <Badge key={key} tone={key === 'checkFailures' && totals[key] > 0 ? 'red' : 'neutral'} mono ring>
            {totals[key]} {label}
          </Badge>
        ))}
      </div>
      {sections.length === 0 ? (
        <p className="text-sm text-muted">Nothing to report for this day.</p>
      ) : (
        sections.map((s) => (
          <section key={s.id} aria-label={s.title} className="flex flex-col gap-1">
            <h3 className="text-sm font-semibold">{s.title}</h3>
            <ul className="divide-y divide-line">
              {s.items.map((item, i) => (
                <TipsItemRow
                  key={`${item.label}-${i}`}
                  item={item}
                  fallbackProjectId={report.projectId}
                  projectNames={projectNames}
                />
              ))}
            </ul>
          </section>
        ))
      )}
    </SectionCard>
  );
}
