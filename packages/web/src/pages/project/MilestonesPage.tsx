import { useProjectLayout } from '../../components/shell/ProjectLayout';
import { MilestonesPanel } from '../../components/milestones/MilestonesPanel';

/**
 * `/projects/:id/milestones` (tab between List and Timeline): the project's milestones with progress, "Show tasks"
 * and create / edit / delete (formerly a section of the Settings tab).
 */
export function MilestonesPage() {
  const { project } = useProjectLayout();
  return <MilestonesPanel projectId={project.id} />;
}
