import { ProjectMetricsPanel } from '../../components/ProjectMetricsPanel';
import { useProjectLayout } from '../../components/shell/ProjectLayout';

/** `/projects/:id/metrics` placeholder: the former collapsible metrics card (redesigned in UI-A T9). */
export function MetricsPage() {
  const { project } = useProjectLayout();
  return <ProjectMetricsPanel projectId={project.id} />;
}
