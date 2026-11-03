import type { Agent } from '@awm/shared';
import { AgentToolCalls } from '@/components/agents/AgentToolCalls';
import { TaskSection } from '@/components/task/TaskSection';

/**
 * "Now" on the task page: the live tool-call trace of the task's agent (CONTRACT "Tool-call trace"), open by default.
 * Hidden without an assigned, listed agent; AgentToolCalls itself renders nothing while the project has `toolTrace`
 * off or the agent has no calls, and the heading only comes with calls (`wrap`).
 */
export function TaskNowSection({ agent, projectId }: { agent: Agent | null | undefined; projectId: string }) {
  if (!agent || agent.removedAt !== null) return null;
  return (
    <AgentToolCalls
      agentId={agent.id}
      projectId={projectId}
      defaultOpen
      wrap={(group) => (
        <TaskSection headingId="task-now-heading" title="Now">
          {group}
        </TaskSection>
      )}
    />
  );
}
