import { useMemo } from 'react';
import { useGlobalTips, useProjects } from '@/api/queries';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { PageHeader } from '@/components/common/PageHeader';
import { TipsReportList } from '@/components/tips/TipsReportList';

/** `/tips`: the daily Features tips reports across all projects, newest first. */
export function GlobalTipsPage() {
  const { data, isPending, error } = useGlobalTips();
  const projects = useProjects();
  const names = useMemo(() => new Map((projects.data ?? []).map((p) => [p.id, p.name])), [projects.data]);
  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="Features tips" subtitle="Daily report across all projects." />
      {isPending ? (
        <Loading />
      ) : error ? (
        <EmptyState title="Could not load Features tips" description={error.message} />
      ) : (
        <TipsReportList reports={data.reports} projectNames={names} />
      )}
    </div>
  );
}
