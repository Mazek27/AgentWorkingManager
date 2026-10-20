import { AGENT_ROLES, type Agent, type AgentRole } from '@awm/shared';
import { useUpdateAgentRole } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { Select, type SelectOption } from '@/components/ui/Select';
import { AGENT_ROLE_UI } from '@/lib/agents/agentRoles';

/** Role control tag (canvas): 1px border, 6px radius, regular weight. A control, not a Badge, so no chip classes. */
const ROLE_TAG_CLASS = 'inline-block rounded-md border border-line-input px-2 py-px text-xs font-normal text-fg-body';

/** "No role" ('') and one option per role, shown as the role's badge (CONTRACT "Agent roles"). */
export function agentRoleOptions(): SelectOption<AgentRole | ''>[] {
  return [
    { value: '', label: <span className="text-xs text-muted">no role</span>, textValue: 'No role' },
    ...AGENT_ROLES.map((r) => ({
      value: r,
      label: <span className={ROLE_TAG_CLASS}>{AGENT_ROLE_UI[r].label}</span>,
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
