import { MessagesPanel } from '../../components/MessagesPanel';
import { ProjectNotesPanel } from '../../components/ProjectNotesPanel';
import { useProjectLayout } from '../../components/shell/ProjectLayout';
import { card } from '../../lib/ui';

/**
 * `/projects/:id/notes`: the project notes card (`flex 3 1 480px`) and the messages card (`flex 2 1 340px`),
 * side by side and wrapping under each other on narrow screens.
 */
export function NotesPage() {
  const { project, agents } = useProjectLayout();
  return (
    <div className="flex flex-wrap items-start gap-6">
      <ProjectNotesPanel projectId={project.id} className="min-w-0 flex-[3_1_480px]" />
      <section
        aria-labelledby="messages-heading"
        className={`${card} flex min-w-0 flex-[2_1_340px] flex-col gap-3.5 p-5`}
      >
        <div className="flex flex-col gap-0.5">
          <h2 id="messages-heading" className="text-base font-semibold">
            Messages
          </h2>
          <span className="text-[13px] text-muted">Agents coordinate here; you can write to them too.</span>
        </div>
        <MessagesPanel projectId={project.id} agents={agents} />
      </section>
    </div>
  );
}
