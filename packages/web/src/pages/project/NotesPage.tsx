import { MessagesPanel } from '../../components/MessagesPanel';
import { ProjectNotesPanel } from '../../components/ProjectNotesPanel';
import { useProjectLayout } from '../../components/shell/ProjectLayout';
import { card } from '../../lib/ui';

/** `/projects/:id/notes` placeholder: the project notes and the messages panel (redesigned in UI-A T10). */
export function NotesPage() {
  const { project, agents } = useProjectLayout();
  return (
    <div className="flex flex-wrap items-start gap-6">
      <div className="min-w-0 flex-[3_1_480px]">
        <ProjectNotesPanel projectId={project.id} />
      </div>
      <section className={`${card} min-w-0 flex-[2_1_340px] p-3`} aria-label="Messages">
        <MessagesPanel projectId={project.id} agents={agents} />
      </section>
    </div>
  );
}
