import { DecisionsPanel } from '@/components/decisions/DecisionsPanel';
import { GrantsPanel } from '@/components/decisions/GrantsPanel';
import { MessagesCard } from '@/components/notes/MessagesCard';
import { ProjectNotesPanel } from '@/components/notes/ProjectNotesPanel';
import { useProjectLayout } from '@/components/shell/ProjectLayout';

/**
 * `/projects/:id/notes`: the project notes card with the decision log under it (`flex: 1`) and the fixed 340px
 * messages card beside it; below `lg` the columns stack.
 */
export function NotesPage() {
  const { project, agents } = useProjectLayout();
  return (
    <div className="flex flex-col items-stretch gap-5 lg:flex-row lg:items-start">
      <div className="flex min-w-0 flex-1 flex-col gap-4">
        <ProjectNotesPanel projectId={project.id} />
        <GrantsPanel projectId={project.id} />
        <DecisionsPanel projectId={project.id} />
      </div>
      <div className="w-full shrink-0 lg:w-[340px]">
        <MessagesCard projectId={project.id} agents={agents} />
      </div>
    </div>
  );
}
