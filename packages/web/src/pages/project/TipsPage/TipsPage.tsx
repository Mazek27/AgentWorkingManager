import { useProjectTips } from '@/api/queries';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { TipsReportList } from '@/components/tips/TipsReportList';

/** `/projects/:id/tips`: the latest daily Features tips reports of the project, newest first. */
export function TipsPage() {
  const { project } = useProjectLayout();
  const { data, isPending, error } = useProjectTips(project.id);
  if (isPending) return <Loading />;
  if (error) return <EmptyState title="Could not load Features tips" description={error.message} />;
  return <TipsReportList reports={data.reports} />;
}
