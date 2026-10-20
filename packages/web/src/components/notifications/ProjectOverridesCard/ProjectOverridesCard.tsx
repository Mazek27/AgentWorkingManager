import type { MyNotificationSettings } from '@awm/shared';
import { Link } from 'react-router';
import { useDeleteProjectOverride, useProjects } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { projectTabHref } from '@/lib/nav/nav';

/** Projects with an override of their own: project link, muted chip, spacer, Remove override. */
export function ProjectOverridesCard({ settings }: { settings: MyNotificationSettings }) {
  const projects = useProjects();
  const remove = useDeleteProjectOverride();
  const name = (id: string) => projects.data?.find((p) => p.id === id)?.name ?? id;
  return (
    <SectionCard
      id="projects"
      title="Project overrides"
      intro="Set in a project's Settings, under Notifications. A project can also be muted."
    >
      {settings.projects.length === 0 ? (
        <p className="text-sm text-muted">No project overrides.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {settings.projects.map(({ projectId, override }) => (
            <li key={projectId} className="flex items-center gap-2 rounded-ctl border border-line px-3 py-2">
              <Link
                to={`${projectTabHref(projectId, 'settings')}#notifications`}
                className="min-w-0 truncate text-[13px] text-accent-text hover:underline"
              >
                {name(projectId)}
              </Link>
              {override.muted && <Badge tone="neutral">muted</Badge>}
              <span className="flex-1" />
              <Button
                variant="link"
                className="text-xs"
                disabled={remove.isPending}
                onClick={() => remove.mutate(projectId)}
              >
                Remove override
              </Button>
            </li>
          ))}
        </ul>
      )}
      <MutationError error={remove.error} />
    </SectionCard>
  );
}
