// Contract between the HTTP layer and the MCP layer.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { currentAgentRequest } from '../services/agent-credentials.js';
import type { Services } from '../services/index.js';
import { currentUser } from '../services/request-user.js';
import { createMcpServer, type McpServerOptions } from './server.js';

export { createMcpServer, type McpServerOptions } from './server.js';

export interface McpHandler {
  /** Handle one HTTP request addressed to the MCP endpoint (any method). */
  handle(request: Request): Promise<Response>;
  /** Release resources (open sessions/transports). */
  close(): Promise<void>;
}

const methodNotAllowed = (): Response =>
  new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed (stateless server: use POST).' },
      id: null,
    }),
    { status: 405, headers: { 'content-type': 'application/json', allow: 'POST' } },
  );

/**
 * Streamable HTTP in STATELESS mode (`sessionIdGenerator: undefined`).
 *
 * Every POST gets a fresh McpServer + transport, closed as soon as the response is produced. Tools are pure
 * request/response over the DB and need no server-initiated messages, so nothing is lost; in exchange the
 * endpoint survives server restarts (no stale `mcp-session-id` -> 404) and serves any number of Claude sessions.
 *
 * - `enableJsonResponse: true`: `handleRequest` resolves only once the JSON-RPC reply is ready, so closing right
 *   after it is safe (with SSE responses the body would still be streaming).
 * - GET (standalone SSE stream) and DELETE (session termination) are meaningless without sessions; per the spec
 *   the server answers 405, which the SDK client (and Claude Code) treat as "no SSE stream offered".
 */
export function createMcpHandler(services: Services, opts: McpServerOptions = {}): McpHandler {
  const inFlight = new Set<{ server: McpServer; transport: WebStandardStreamableHTTPServerTransport }>();

  return {
    async handle(request) {
      if (request.method !== 'POST') return methodNotAllowed();

      const agentRequest = currentAgentRequest();
      const server = createMcpServer(services, {
        ...opts,
        user: currentUser(),
        ...(agentRequest ? { agentRequest } : {}),
      });
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      const entry = { server, transport };
      inFlight.add(entry);
      // A client that disconnects mid-call (e.g. during wait_for_answer) closes the server, which aborts the
      // in-flight handlers' `extra.signal`.
      const onAbort = () => void server.close().catch(() => {});
      request.signal.addEventListener('abort', onAbort, { once: true });
      try {
        await server.connect(transport);
        return await transport.handleRequest(request);
      } finally {
        request.signal.removeEventListener('abort', onAbort);
        inFlight.delete(entry);
        // McpServer.close() also closes its transport.
        await server.close().catch(() => {});
      }
    },

    async close() {
      const entries = [...inFlight];
      inFlight.clear();
      await Promise.all(entries.map((e) => e.server.close().catch(() => {})));
    },
  };
}
