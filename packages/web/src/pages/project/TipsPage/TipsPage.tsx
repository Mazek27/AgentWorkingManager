import { useState } from 'react';
import { useProjectFriction, useProjectTips } from '@/api/queries';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { FrictionCard, type FrictionDays } from '@/components/tips/FrictionCard';
import { TipsReportList } from '@/components/tips/TipsReportList';

/** `/projects/:id/tips`: the grouped friction lines of a period, then the latest daily reports, newest first. */
export function TipsPage() {
  const { project } = useProjectLayout();
  const [days, setDays] = useState<FrictionDays>('30');
  const friction = useProjectFriction(project.id, Number(days));
  const { data, isPending, error } = useProjectTips(project.id);
  if (isPending) return <Loading />;
  if (error) return <EmptyState title="Could not load Features tips" description={error.message} />;
  return (
    <div className="flex flex-col gap-4">
      {friction.error ? (
        <EmptyState title="Could not load friction lines" description={friction.error.message} />
      ) : (
        <FrictionCard projectId={project.id} items={friction.data} days={days} onDaysChange={setDays} />
      )}
      <TipsReportList reports={data.reports} />
    </div>
  );
}
