// Contract between the HTTP layer and the MCP layer.
// The MCP implementation replaces this stub; the signature must stay the same.
import type { Services } from '../services/index.js';

export interface McpHandler {
  /** Handle one HTTP request addressed to the MCP endpoint (any method). */
  handle(request: Request): Promise<Response>;
  /** Release resources (open sessions/transports). */
  close(): Promise<void>;
}

export function createMcpHandler(_services: Services): McpHandler {
  return {
    async handle() {
      return new Response(JSON.stringify({ error: 'MCP not implemented yet' }), {
        status: 501,
        headers: { 'content-type': 'application/json' },
      });
    },
    async close() {},
  };
}
