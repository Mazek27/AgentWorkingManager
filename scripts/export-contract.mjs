#!/usr/bin/env node
// Exports every `*Schema` of @awm/shared (zod) as JSON Schema to crates/awm-shared/contract/schemas.json
// (docs/plans/rust-rewrite-adr.md section 5: zod stays the web contract, Rust is checked against it).
// Usage: node scripts/export-contract.mjs          write the file
//        node scripts/export-contract.mjs --check  exit 1 when the committed file differs from a fresh export
// Needs the built package (`pnpm --filter @awm/shared build`); without it --check prints a notice and exits 0.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'crates/awm-shared/contract/schemas.json');
const dist = join(root, 'packages/shared/dist/index.js');

/** Pure: `{ name: zodSchema }` -> `{ name: jsonSchema }`, sorted; unrepresentable schemas become `{}` (listed in `skipped`). */
export function exportSchemas(shared, toJSONSchema) {
  const schemas = {};
  const skipped = [];
  for (const name of Object.keys(shared).sort()) {
    const s = shared[name];
    if (!name.endsWith('Schema') || typeof s?.safeParse !== 'function') continue;
    // request schemas describe what the server accepts (input), everything else what it sends (output)
    const io = /(Input|Query|Params)Schema$/.test(name) ? 'input' : 'output';
    try {
      schemas[name.slice(0, -'Schema'.length)] = toJSONSchema(s, {
        io,
        unrepresentable: 'any',
        target: 'draft-2020-12',
      });
    } catch {
      skipped.push(name);
      schemas[name.slice(0, -'Schema'.length)] = {};
    }
  }
  return { schemas, skipped };
}

async function main() {
  const check = process.argv.includes('--check');
  if (!existsSync(dist)) {
    if (check) {
      console.log('notice: contract drift check skipped (build @awm/shared first: pnpm --filter @awm/shared build)');
      return 0;
    }
    console.error('error: packages/shared/dist missing; run pnpm --filter @awm/shared build');
    return 1;
  }
  const shared = await import(pathToFileURL(dist).href);
  const { z } = await import(pathToFileURL(join(root, 'packages/shared/node_modules/zod/index.js')).href);
  const { schemas, skipped } = exportSchemas(shared, z.toJSONSchema);
  // one schema per line: compact, and a changed schema is a one-line diff
  const text = `{\n${Object.entries(schemas)
    .map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
    .join(',\n')}\n}\n`;
  if (!check) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, text);
    console.log(`wrote ${Object.keys(schemas).length} schemas (${skipped.length} unrepresentable as {}) to ${out}`);
    return 0;
  }
  if (!existsSync(out) || readFileSync(out, 'utf8') !== text) {
    console.error(
      'error: crates/awm-shared/contract/schemas.json is stale: @awm/shared changed; run node scripts/export-contract.mjs, update the Rust types in crates/awm-shared and commit',
    );
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main());
