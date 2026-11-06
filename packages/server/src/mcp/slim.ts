import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

// The MCP SDK renders every tool's zod schema to JSON Schema on tools/list. Some parts of that output are pure
// size without information for a client (CONTRACT "MCP resources"): the draft-07 `$schema` marker on each
// inputSchema, the `execution: { taskSupport: 'forbidden' }` default, the long regex `pattern` zod emits next to
// `format: date | date-time`, `minLength: 1` (zod `.min(1)`) and the +-MAX_SAFE_INTEGER bounds zod adds to `.int()`.
// Validation is unchanged: the server still parses arguments with the zod schemas.

type Json = Record<string, unknown>;
type ListHandler = (request: unknown, extra: unknown) => Promise<{ tools?: Json[] } & Json>;

const FORMATS_WITH_PATTERN = new Set(['date', 'date-time']);

function stripSizeOnly(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) stripSizeOnly(item);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const obj = node as Json;
  if (typeof obj.format === 'string' && FORMATS_WITH_PATTERN.has(obj.format)) delete obj.pattern;
  if (obj.minLength === 1) delete obj.minLength;
  if (obj.minimum === -Number.MAX_SAFE_INTEGER) delete obj.minimum;
  if (obj.maximum === Number.MAX_SAFE_INTEGER) delete obj.maximum;
  for (const value of Object.values(obj)) stripSizeOnly(value);
}

/** Removes the size-only parts of one `tools/list` entry (see the module comment). */
export function slimTool(tool: Json): Json {
  // A display name next to `name`; agents read `name` and `description`.
  delete tool.title;
  const execution = tool.execution as Json | undefined;
  if (execution && Object.keys(execution).length === 1 && execution.taskSupport === 'forbidden') delete tool.execution;
  const schema = tool.inputSchema as Json | undefined;
  if (schema) {
    delete schema.$schema;
    stripSizeOnly(schema);
  }
  return tool;
}

/** Wraps the SDK's `tools/list` handler so its tools go through `slimTool`. Call after the tools are registered. */
export function slimToolList(mcpServer: McpServer): void {
  const handlers = (mcpServer.server as unknown as { _requestHandlers?: Map<string, ListHandler> })._requestHandlers;
  const original = handlers?.get('tools/list');
  if (!handlers || !original) return;
  handlers.set('tools/list', async (request, extra) => {
    const result = await original(request, extra);
    for (const tool of result.tools ?? []) slimTool(tool);
    return result;
  });
}
