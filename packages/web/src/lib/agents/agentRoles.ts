import { AGENT_ROLES, type AgentRole } from '@awm/shared';
import type { BadgeTone } from '@/lib/common/tones';

/** Display name, badge tone and tooltip of each agent role (CONTRACT "Agent roles"). */
export const AGENT_ROLE_UI: Record<AgentRole, { label: string; tone: BadgeTone; tip: string }> = {
  planner: { label: 'planner', tone: 'purple', tip: 'Planner: breaks work down into tasks and steps' },
  implementer: { label: 'implementer', tone: 'accent', tip: 'Implementer: writes the code of a task' },
  reviewer: { label: 'reviewer', tone: 'amber', tip: 'Reviewer: reviews the changes of a task' },
  other: { label: 'other', tone: 'neutral', tip: 'Role: other' },
};

/** Options of the List / Board role filter: "All roles" ('') and one per role. */
export function roleFilterOptions(): { value: AgentRole | ''; label: string }[] {
  return [
    { value: '', label: 'All roles' },
    ...AGENT_ROLES.map((r) => ({ value: r, label: `Role: ${AGENT_ROLE_UI[r].label}` })),
  ];
}
