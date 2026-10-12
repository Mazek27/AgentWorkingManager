import type { AgentRole } from '@awm/shared';
import { AGENT_ROLE_UI } from '@/lib/agents/agentRoles';
import { Badge } from '@/components/ui/Badge';

/** The agent's role chip (CONTRACT "Agent roles"); renders nothing for an agent without a role. */
export function AgentRoleBadge({ role, className }: { role: AgentRole | null; className?: string }) {
  if (!role) return null;
  const ui = AGENT_ROLE_UI[role];
  return (
    <Badge tone={ui.tone} tip={ui.tip} aria-label={`Role: ${ui.label}`} className={className}>
      {ui.label}
    </Badge>
  );
}
