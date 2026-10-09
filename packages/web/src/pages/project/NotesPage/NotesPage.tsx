import { DecisionsPanel } from '@/components/decisions/DecisionsPanel';
import { MessagesPanel } from '@/components/notes/MessagesPanel';
import { ProjectNotesPanel } from '@/components/notes/ProjectNotesPanel';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { Card } from '@/components/ui/Card';

/**
 * `/projects/:id/notes`: the project notes card with the decision log under it (`flex 3 1 480px`) and the messages
 * card (`flex 2 1 340px`), side by side and wrapping under each other on narrow screens.
 */
export function NotesPage() {
  const { project, agents } = useProjectLayout();
  return (
    <div className="flex flex-wrap items-start gap-6">
      <div className="flex min-w-0 flex-[3_1_480px] flex-col gap-6">
        <ProjectNotesPanel projectId={project.id} />
        <DecisionsPanel projectId={project.id} />
      </div>
      {/* Not SectionCard: its intro line sits 12px under the heading, this card's 2px. */}
      <Card as="section" aria-labelledby="messages-heading" className="flex min-w-0 flex-[2_1_340px] flex-col gap-3.5 p-5">
        <div className="flex flex-col gap-0.5">
          <h2 id="messages-heading" className="text-base font-semibold">
            Messages
          </h2>
          <span className="text-[13px] text-muted">Agents coordinate here; you can write to them too.</span>
        </div>
        <MessagesPanel projectId={project.id} agents={agents} />
      </Card>
    </div>
  );
}
