import type { Agent } from '@awm/shared';
import { MessagesPanel } from '@/components/notes/MessagesPanel';
import { Card } from '@/components/ui/Card';

export interface MessagesCardProps {
  projectId: string;
  agents: Agent[];
}

/** The Notes page's right column: the project message feed in a 20px-padded card with a heading and intro caption. */
export function MessagesCard({ projectId, agents }: MessagesCardProps) {
  return (
    <Card as="section" aria-labelledby="messages-heading" className="flex min-w-0 flex-col gap-3.5 p-5">
      <div className="flex flex-col gap-0.5">
        <h2 id="messages-heading" className="text-base font-semibold">
          Messages
        </h2>
        <span className="text-[13px] text-muted">Agents coordinate here; you can write to them too.</span>
      </div>
      <MessagesPanel projectId={projectId} agents={agents} />
    </Card>
  );
}
