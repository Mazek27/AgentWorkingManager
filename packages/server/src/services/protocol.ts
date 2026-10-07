import { AWM_PROTOCOL_VERSION, type ProtocolStatus } from '@awm/shared';

/**
 * One-line notice for `register_agent` when the client's protocol differs from the server's
 * (undefined when current). Agents relay it to the user once; it never fails the call.
 */
export function protocolNotice(
  status: ProtocolStatus,
  client?: number | null,
  server: number = AWM_PROTOCOL_VERSION,
): string | undefined {
  if (status === 'current') return undefined;
  if (status === 'newer') {
    return `Your AWM instructions are protocol ${client}; this AWM server is older (protocol ${server}). Some steps may not work. Tell the user once: rebuild and restart AWM.`;
  }
  const declared = client === undefined || client === null ? 'unversioned (protocol 0)' : `protocol ${client}`;
  return `Your AWM instructions are ${declared}; this server speaks protocol ${server}. Follow the server's MCP instructions. Tell the user once: run "awm init <repo>" to refresh CLAUDE.md, or update the awm plugin.`;
}
