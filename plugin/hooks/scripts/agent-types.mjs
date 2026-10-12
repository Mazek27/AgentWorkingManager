// Subagent types that subagent-lifecycle treats specially (dependency-free, imported by the hook and its tests).
// A Claude Code `agent_type` / `subagent_type` is the agent's name: `general-purpose`, `Explore`, ... for built-ins and
// `<plugin>:<name>` for plugin agents (`awm:inbox-digest`). Matching is case-insensitive and tolerant of the prefix:
// `inbox-digest`, `awm:inbox-digest` and `plugin:awm:inbox-digest` all match; `other:inbox-digest` does not.

/**
 * Lightweight AWM plugin agents: SubagentStart creates no subtask and registers no agent for them.
 * - `awm:inbox-digest` reads the parent agent's inbox, so it is told to use the PARENT's agentId.
 * - `awm:test-runner` gets no board entry at all (its result goes back to the parent, which reports it).
 */
export const LIGHT_AGENT_TYPES = Object.freeze(['awm:inbox-digest', 'awm:test-runner']);

/** The light agent that works with the parent's agentId (the inbox belongs to the parent). */
export const INBOX_DIGEST_AGENT_TYPE = 'awm:inbox-digest';

/**
 * Built-in agent types without MCP tools: SubagentStart still records their subtask and report, but gives them no
 * AWM instruction line (they cannot call add_note / add_links).
 */
export const TOOLLESS_AGENT_TYPES = Object.freeze(['claude-code-guide', 'statusline-setup']);

/** `{plugin, name}` of an agent type, lower-cased; plugin '' for a bare name. */
function parse(type) {
  const parts = String(type || '')
    .trim()
    .toLowerCase()
    .split(':')
    .map((p) => p.trim())
    .filter(Boolean);
  const name = parts.pop() || '';
  return { prefix: parts, name };
}

/** True when `type` names the plugin agent `canonical` (`awm:<name>`), with or without the `awm:` prefix. */
export function sameAgentType(type, canonical) {
  const a = parse(type);
  const b = parse(canonical);
  if (!a.name || a.name !== b.name) return false;
  if (a.prefix.length === 0 || b.prefix.length === 0) return true;
  // `plugin:awm:x` or `awm:x`: the canonical plugin name must be one of the prefix segments.
  return b.prefix.every((seg) => a.prefix.includes(seg));
}

/** The canonical light agent type (`awm:inbox-digest` / `awm:test-runner`) that `type` names, else null. */
export function lightAgentType(type) {
  return LIGHT_AGENT_TYPES.find((t) => sameAgentType(type, t)) || null;
}

/** True for an agent type without AWM tools (exact built-in name, case-insensitive). */
export function isToollessAgentType(type) {
  const t = String(type || '').trim().toLowerCase();
  return TOOLLESS_AGENT_TYPES.includes(t);
}
