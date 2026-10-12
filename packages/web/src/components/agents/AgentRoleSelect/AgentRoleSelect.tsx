import { AGENT_ROLES, type Agent, type AgentRole } from '@awm/shared';
import { useUpdateAgentRole } from '@/api/queries';
import { AGENT_ROLE_UI } from '@/lib/agents/agentRoles';
import { MutationError } from '@/components/common/MutationError';
import { Badge } from '@/components/ui/Badge';
import { Select, type SelectOption } from '@/components/ui/Select';

/** "No role" ('') and one option per role, shown as the role's badge (CONTRACT "Agent roles"). */
export function agentRoleOptions(): SelectOption<AgentRole | ''>[] {
  return [
    { value: '', label: <span className="text-xs text-muted">no role</span>, textValue: 'No role' },
    ...AGENT_ROLES.map((r) => ({
      value: r,
      label: <Badge tone={AGENT_ROLE_UI[r].tone}>{AGENT_ROLE_UI[r].label}</Badge>,
      textValue: AGENT_ROLE_UI[r].label,
    })),
  ];
}

/**
 * The agent's role as an editable select (Agents page): picking a role sets it, "no role" clears it
 * (`PATCH /api/agents/:id`); the list refreshes through `agent.changed`. A failed write shows a short error line.
 */
export function AgentRoleSelect({ agent }: { agent: Pick<Agent, 'id' | 'name' | 'role'> }) {
  const update = useUpdateAgentRole();
  return (
    <span className="inline-flex flex-col">
      <Select<AgentRole | ''>
        aria-label={`Role of ${agent.name}`}
        value={agent.role ?? ''}
        onValueChange={(v) => update.mutate({ id: agent.id, role: v === '' ? null : v })}
        options={agentRoleOptions()}
        variant="link"
        fit="content"
        disabled={update.isPending}
        className="no-underline hover:no-underline"
      />
      <MutationError error={update.error} size="xs" prefix="Could not change the role: " />
    </span>
  );
}
