#!/usr/bin/env node
// Generates the Rust copy of the MCP `tools/list` from the Node server (AWM-749): `crates/awm-http/contract/mcp-tools.json`
// is the exact `result.tools` array the Node server answers (slimmed, descriptions and aliases included, same tool
// order). The Rust server registers its tools from this file (`rmcp::model::Tool` built from each entry), so
// `tools/list` cannot drift; a tool ticket only adds the handler.
//
//   node scripts/gen-rust-mcp-tools.mjs           write the file
//   node scripts/gen-rust-mcp-tools.mjs --check   exit 1 when the file differs from a fresh export
//
// Needs the built server (`pnpm build`); without it --check prints a notice and exits 0 (like export-contract.mjs).
// Until the cutover the TypeScript tools are the one place a tool changes; afterwards this file is the source.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'crates/awm-http/contract/mcp-tools.json');
const serverJs = join(root, 'packages/server/dist/mcp/server.js');

/** One tool per line: a changed tool is a one-line diff. */
export const render = (tools) => `[\n${tools.map((t) => JSON.stringify(t)).join(',\n')}\n]\n`;

/** `services` whose every member (and member of a member) is a stub: tool registration only reads them in handlers. */
const stub = () => new Proxy(() => stub(), { get: (_t, p) => (p === 'then' ? undefined : stub()) });

async function fresh() {
  const sdk = createRequire(join(root, 'packages/server/package.json'));
  const { Client } = await import(pathToFileURL(sdk.resolve('@modelcontextprotocol/sdk/client/index.js')).href);
  const { InMemoryTransport } = await import(
    pathToFileURL(sdk.resolve('@modelcontextprotocol/sdk/inMemory.js')).href
  );
  const { createMcpServer } = await import(pathToFileURL(serverJs).href);
  const server = createMcpServer(stub());
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'gen', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  await client.close();
  return render(tools);
}

async function main() {
  const check = process.argv.includes('--check');
  if (!existsSync(serverJs)) {
    if (check) {
      console.log('notice: MCP tools drift check skipped (build the server first: pnpm build)');
      return 0;
    }
    console.error('error: packages/server/dist missing; run pnpm build');
    return 1;
  }
  const text = await fresh();
  if (!check) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, text);
    console.log(`wrote ${out}`);
    return 0;
  }
  const have = existsSync(out) ? readFileSync(out, 'utf8') : '';
  if (have === text) return 0;
  console.error(
    'error: crates/awm-http/contract/mcp-tools.json differs from the Node tools/list; run node scripts/gen-rust-mcp-tools.mjs',
  );
  return 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) process.exit(await main());
