import type { ProjectWithCounts } from '@awm/shared';
import {
  useGithubStatus,
  useLabels,
  useNotificationSettings,
  useProjectAgents,
  useProjects,
  useTemplates,
} from '@/api/queries';
import { ProgressTracker } from '@/components/common/ProgressTracker';
import { cardVariants } from '@/components/ui/Card';
import { projectSetupSteps, setupComplete } from '@/lib/setup/setup';

/** The "Project setup" card for a loaded project: nothing until the data is in, and nothing once every step is done. */
export function ProjectSetupCard({
  project,
  compact = false,
  className,
}: {
  project: ProjectWithCounts;
  compact?: boolean;
  className?: string;
}) {
  const labels = useLabels(project.id);
  const templates = useTemplates(project.id);
  const github = useGithubStatus();
  const notifications = useNotificationSettings();
  const agents = useProjectAgents(project.id, true, { includeRemoved: true });
  const steps = projectSetupSteps({
    project,
    labelCount: labels.data?.length,
    templateCount: templates.data?.length,
    githubConfigured: github.data?.configured,
    notificationSettings: notifications.data,
    agentCount: agents.data?.length,
  });
  const loading = [labels, templates, github, agents].some((q) => q.isPending);
  if (loading || setupComplete(steps)) return null;
  return (
    <section aria-label="Project setup" className={cardVariants({ className: compact ? 'p-3.5' : 'p-[18px]' })}>
      <ProgressTracker title={`Project setup: ${project.name}`} steps={steps} compact={compact} className={className} />
    </section>
  );
}

/** Setup card of the project with this id, found in the shared projects list (it carries the task counts). */
export function ProjectSetupCardById({ projectId, compact = false }: { projectId: string; compact?: boolean }) {
  const projects = useProjects();
  const project = projects.data?.find((p) => p.id === projectId);
  return project ? <ProjectSetupCard project={project} compact={compact} /> : null;
}
