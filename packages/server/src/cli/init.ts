import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CLAUDE_MD_BLOCK, CLAUDE_MD_END, CLAUDE_MD_START } from './claude-md-block.js';

export const DEFAULT_MCP_URL = 'http://localhost:4000/mcp';

export interface InitOptions {
  targetDir: string;
  url?: string;
}

export interface InitResult {
  mcpJsonPath: string;
  claudeMdPath: string;
  /** What happened to CLAUDE.md. */
  claudeMdAction: 'created' | 'updated' | 'appended' | 'unchanged';
}

async function readIfExists(file: string): Promise<string | null> {
  return existsSync(file) ? readFile(file, 'utf8') : null;
}

/** Inserts or replaces the AWM block in `existing` (null = no file yet). */
export function upsertBlock(existing: string | null, block: string = CLAUDE_MD_BLOCK): string {
  if (existing === null || existing.trim() === '') return `${block}\n`;
  const start = existing.indexOf(CLAUDE_MD_START);
  const end = start === -1 ? -1 : existing.indexOf(CLAUDE_MD_END, start);
  if (start !== -1 && end !== -1) {
    return existing.slice(0, start) + block + existing.slice(end + CLAUDE_MD_END.length);
  }
  const base = existing.replace(/\s+$/, '');
  return `${base}\n\n${block}\n`;
}

export async function runInit(opts: InitOptions): Promise<InitResult> {
  const targetDir = path.resolve(opts.targetDir);
  const url = opts.url ?? DEFAULT_MCP_URL;
  await mkdir(targetDir, { recursive: true });

  // (a) .mcp.json — merge, preserving other servers.
  const mcpJsonPath = path.join(targetDir, '.mcp.json');
  let config: Record<string, unknown> = {};
  const rawMcp = await readIfExists(mcpJsonPath);
  if (rawMcp !== null && rawMcp.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawMcp);
    } catch (err) {
      throw new Error(`Cannot parse existing ${mcpJsonPath}: ${(err as Error).message}`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${mcpJsonPath} must contain a JSON object`);
    }
    config = parsed as Record<string, unknown>;
  }
  const servers =
    config.mcpServers && typeof config.mcpServers === 'object' && !Array.isArray(config.mcpServers)
      ? (config.mcpServers as Record<string, unknown>)
      : {};
  servers.awm = { type: 'http', url };
  config.mcpServers = servers;
  await writeFile(mcpJsonPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');

  // (b) CLAUDE.md — upsert the marked block.
  const claudeMdPath = path.join(targetDir, 'CLAUDE.md');
  const existing = await readIfExists(claudeMdPath);
  const next = upsertBlock(existing);
  let claudeMdAction: InitResult['claudeMdAction'];
  if (existing === null) claudeMdAction = 'created';
  else if (next === existing) claudeMdAction = 'unchanged';
  else claudeMdAction = existing.includes(CLAUDE_MD_START) ? 'updated' : 'appended';
  if (next !== existing) await writeFile(claudeMdPath, next, 'utf8');

  return { mcpJsonPath, claudeMdPath, claudeMdAction };
}
