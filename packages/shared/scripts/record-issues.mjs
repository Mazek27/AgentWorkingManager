#!/usr/bin/env node
// Records the exact zod issue lists of INVALID inputs for every REST body / query / MCP tool input schema of
// @awm/shared into src/issues.cases.json. crates/awm-shared/src/issues_cases.rs asserts the Rust validation pipeline
// produces the same issues. The inputs are derived from each schema's JSON Schema (a valid base object, then one
// mutation per field: missing, wrong type, empty, too long, bad enum / pattern / format, array limits, ...), so a new
// schema or a new limit is picked up by `pnpm --filter @awm/shared record:issues` (run `build` first).
// Usage: node scripts/record-issues.mjs          write src/issues.cases.json
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { toJSONSchema } from 'zod';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const casesFile = join(root, 'src/issues.cases.json');
const MAX_CASES = 10; // per schema
const NAME_RX = /(Input|Query|Body)(Schema)?$/;

const SHA = 'a'.repeat(40);
// valid bases the generic sample cannot guess (refined formats)
const BASES = {
  AddLinksInput: { files: ['a.ts'] },
  AttachDocumentInput: { name: 'a.md' },
  AttachDocumentMcpInput: { name: 'a.md' },
  BulkUpdateTasksInput: { patch: { priority: 'p1' } },
  CreateScheduleInput: { cron: '0 9 * * *' },
  CreateWebhookInput: { personal: true },
  ParkAgentInput: { deadline: '2026-01-15T10:00:00Z' },
  RecordGateCheckInput: { sha: SHA, base: SHA },
  ReviewRecordInput: { sha: SHA },
  SetMyEmailInput: { email: 'a@example.com' },
  SetProjectDigestInput: { cron: '0 9 * * *' },
  TimeTravelQuery: { at: '2026-01-15T10:00:00Z' },
};

const nonNull = (alts) => alts.filter((a) => a.type !== 'null');
const long = (n, ch = 'x') => ch.repeat(n);

/** A valid value for a JSON Schema node (best effort; the base is verified by safeParse). */
export function sample(node) {
  if (node.const !== undefined) return node.const;
  if (node.enum) return node.enum[0];
  const alts = node.anyOf ?? node.oneOf;
  if (alts) return sample(nonNull(alts)[0] ?? alts[0]);
  switch (node.type) {
    case 'string': {
      if (node.format === 'date') return '2026-01-15';
      if (node.format === 'uri') return 'https://example.com/x';
      if (node.pattern?.includes('0-9a-fA-F')) return 'abc1234';
      if (node.pattern?.includes('[A-Z][A-Z0-9]')) return 'AWM';
      return long(Math.max(node.minLength ?? 0, 1));
    }
    case 'integer':
    case 'number':
      return node.minimum ?? (node.exclusiveMinimum === undefined ? 1 : node.exclusiveMinimum + 1);
    case 'boolean':
      return false;
    case 'array':
      return Array.from({ length: node.minItems ?? 0 }, () => sample(node.items ?? {}));
    case 'object': {
      const out = {};
      for (const k of node.required ?? []) out[k] = sample(node.properties?.[k] ?? {});
      return out;
    }
    default:
      return 'x';
  }
}

/** [kind, mutated value] pairs for one property schema (`undefined` = the field is dropped). */
function mutations(prop, required) {
  const out = [];
  if (required) out.push(['missing', undefined]);
  const alts = prop.anyOf ?? prop.oneOf;
  const n = alts ? (nonNull(alts)[0] ?? alts[0]) : prop;
  if (alts && nonNull(alts).length > 1) return out; // unions: only the missing case
  const wrong = (kind, v) => out.push([`wrong type ${kind}`, v]);
  switch (n.type) {
    case 'string':
      wrong('number', 123);
      if (n.minLength >= 1) out.push(['empty', '']);
      if (n.maxLength) out.push(['too long', long(n.maxLength + 1)]);
      if (n.enum) out.push(['bad enum', 'bogus']);
      if (n.format === 'date') out.push(['bad date', '2026-13-45']);
      if (n.format === 'uri') out.push(['bad url', 'not a url']);
      if (n.pattern) out.push(['bad pattern', 'not valid!']);
      break;
    case 'integer':
    case 'number':
      wrong('string', 'x');
      if (n.minimum !== undefined) out.push(['below min', n.minimum - 1]);
      if (n.maximum !== undefined) out.push(['above max', n.maximum + 1]);
      if (n.exclusiveMinimum !== undefined) out.push(['at exclusive min', n.exclusiveMinimum]);
      if (n.type === 'integer') out.push(['not an integer', 1.5]);
      break;
    case 'boolean':
      wrong('string', 'yes');
      break;
    case 'array': {
      wrong('string', 'x');
      const el = sample(n.items ?? {});
      if (n.maxItems) out.push(['too many items', Array.from({ length: n.maxItems + 1 }, () => el)]);
      if (n.minItems >= 1) out.push(['too few items', []]);
      out.push(['wrong element type', [null]]);
      break;
    }
    case 'object':
      wrong('string', 'x');
      break;
    default:
      if (n.enum) out.push(['bad enum', 'bogus']);
  }
  return out;
}

function pick(all) {
  // round-robin over the mutation kinds so every kind of check is represented before the cap cuts
  const byKind = new Map();
  for (const m of all) byKind.set(m.kind, [...(byKind.get(m.kind) ?? []), m]);
  const picked = [];
  for (let round = 0; picked.length < MAX_CASES; round++) {
    let any = false;
    for (const list of byKind.values()) {
      if (list[round] && picked.length < MAX_CASES) {
        picked.push(list[round]);
        any = true;
      }
    }
    if (!any) break;
  }
  return picked;
}

/** `[{schema, name, input, issues}]` for every input schema of `shared`; also returns the schemas left out. */
export function buildCases(shared) {
  const cases = [];
  const skipped = [];
  for (const exportName of Object.keys(shared).sort()) {
    const s = shared[exportName];
    if (!NAME_RX.test(exportName) || typeof s?.safeParse !== 'function') continue;
    const schema = exportName.replace(/Schema$/, '');
    let js;
    try {
      js = toJSONSchema(s, { io: 'input', unrepresentable: 'any', target: 'draft-2020-12' });
    } catch {
      skipped.push(`${schema} (no JSON Schema)`);
      continue;
    }
    if (js.type !== 'object') {
      skipped.push(`${schema} (not an object)`);
      continue;
    }
    // a refine ("provide at least one field", a cron or sha format) rejects the plain sample: use an override, else
    // the first single optional field that makes it valid
    const plain = sample(js);
    const base = [
      { ...plain, ...BASES[schema] },
      ...Object.entries(js.properties ?? {}).map(([k, p]) => ({ ...plain, [k]: sample(p) })),
    ].find((b) => s.safeParse(b).success);
    if (!base) {
      skipped.push(`${schema} (no valid base)`);
      continue;
    }
    const required = new Set(js.required ?? []);
    const all = [];
    for (const [key, prop] of Object.entries(js.properties ?? {})) {
      for (const [kind, v] of mutations(prop, required.has(key))) {
        const input = { ...base };
        if (v === undefined) delete input[key];
        else input[key] = v;
        all.push({
          kind: kind.split(' ')[0] + (kind.startsWith('wrong') ? ' type' : ''),
          name: `${key}: ${kind}`,
          input,
          key,
          v,
        });
      }
    }
    const picked = pick(all);
    // two simultaneous problems pin the order of the issues
    if (all.length >= 2) {
      const a = all[0];
      const b = all.find((m) => m.key !== a.key && m.v !== undefined) ?? all[1];
      const input = { ...base, ...a.input, ...b.input };
      for (const m of [a, b]) if (m.v === undefined) delete input[m.key];
      picked.push({ name: `${a.name} + ${b.name}`, input });
    }
    picked.push({ name: 'not an object', input: 'x' });
    for (const { name, input } of picked) {
      const r = s.safeParse(input);
      if (r.success) continue; // a mutation the schema accepts (e.g. a field it coerces) is no invalid case
      cases.push({ schema, name, input, issues: JSON.parse(JSON.stringify(r.error.issues)) });
    }
  }
  return { cases, skipped };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const shared = await import(pathToFileURL(join(root, 'dist/index.js')).href);
  const { cases, skipped } = buildCases(shared);
  writeFileSync(casesFile, `${JSON.stringify(cases, null, 2)}\n`);
  console.log(`${cases.length} cases, ${new Set(cases.map((c) => c.schema)).size} schemas`);
  if (skipped.length) console.log(`skipped: ${skipped.join(', ')}`);
}
