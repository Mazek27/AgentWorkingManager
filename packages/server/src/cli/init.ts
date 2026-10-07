import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AWM_PROTOCOL_VERSION } from '@awm/shared';
import { CLAUDE_MD_BLOCK, CLAUDE_MD_END, CLAUDE_MD_START_RE } from './claude-md-block.js';

export const DEFAULT_MCP_URL = 'http://localhost:4000/mcp';

/** State of the AWM block in a CLAUDE.md (see CONTRACT "Protocol versioning"). */
export type BlockState = 'missing' | 'current' | 'outdated' | 'modified' | 'newer' | 'corrupt';

export interface BlockInspection {
  state: BlockState;
  /** Protocol version declared by the start marker (0 = legacy unversioned marker). */
  version?: number;
  /** Why the block is corrupt. */
  reason?: string;
  /** Offsets of the block (start marker to end of end marker) in the LF-normalized text. */
  start?: number;
  end?: number;
}

export interface InitOptions {
  targetDir: string;
  url?: string;
  /** Replace a block written by a newer awm (never repairs a corrupt one). */
  force?: boolean;
}

export interface InitResult {
  mcpJsonPath: string;
  claudeMdPath: string;
  /** What happened to CLAUDE.md. */
  claudeMdAction: 'created' | 'updated' | 'appended' | 'unchanged';
  /** The block's state before this run. */
  previous: BlockInspection;
}

export interface CheckResult {
  claudeMdPath: string;
  state: BlockState;
  version?: number;
  /** 0 = current, 1 = missing/outdated/modified (`awm init` fixes it), 2 = newer/corrupt (needs attention). */
  exitCode: 0 | 1 | 2;
  message: string;
}

/** `awm init` refused to touch CLAUDE.md (corrupt block, or newer block without --force). */
export class InitRefusedError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = 'InitRefusedError';
  }
}

async function readIfExists(file: string): Promise<string | null> {
  return existsSync(file) ? readFile(file, 'utf8') : null;
}

const toLf = (s: string) => s.replace(/\r\n/g, '\n');

/** Locates and classifies the AWM block in a CLAUDE.md (null = no file). CRLF is compared as LF. */
export function inspectBlock(content: string | null): BlockInspection {
  if (content === null) return { state: 'missing' };
  const text = toLf(content);
  const starts = [...text.matchAll(new RegExp(CLAUDE_MD_START_RE.source, 'g'))];
  if (starts.length === 0) return { state: 'missing' };
  const first = starts[0]!;
  const version = first[1] === undefined ? 0 : Number(first[1]);
  if (starts.length > 1) return { state: 'corrupt', version, reason: `${starts.length} start markers` };
  const start = first.index;
  const endIdx = text.indexOf(CLAUDE_MD_END, start + first[0].length);
  if (endIdx === -1) return { state: 'corrupt', version, reason: 'start marker without end marker' };
  const end = endIdx + CLAUDE_MD_END.length;
  const range = { version, start, end };
  if (version < AWM_PROTOCOL_VERSION) return { state: 'outdated', ...range };
  if (version > AWM_PROTOCOL_VERSION) return { state: 'newer', ...range };
  return { state: text.slice(start, end) === CLAUDE_MD_BLOCK ? 'current' : 'modified', ...range };
}

/**
 * Computes the new CLAUDE.md content (null = no file yet). Replaces the block in place, or appends it
 * when missing. Throws InitRefusedError for a corrupt block, or a newer one unless `force`.
 * Keeps the file's line endings (CRLF if the file uses CRLF).
 */
export function upsertBlock(existing: string | null, opts: { force?: boolean } = {}): string {
  if (existing === null || existing.trim() === '') return `${CLAUDE_MD_BLOCK}\n`;
  const info = inspectBlock(existing);
  if (info.state === 'corrupt') {
    throw new InitRefusedError(`AWM block in CLAUDE.md is corrupt (${info.reason}); fix it by hand, then rerun awm init.`);
  }
  if (info.state === 'newer' && !opts.force) {
    throw new InitRefusedError(
      `AWM block in CLAUDE.md was written by a newer awm (protocol ${info.version} > ${AWM_PROTOCOL_VERSION}); ` +
        'update awm, or pass --force to downgrade it.',
    );
  }
  const crlf = existing.includes('\r\n');
  const text = toLf(existing);
  const next =
    info.state === 'missing'
      ? `${text.replace(/\s+$/, '')}\n\n${CLAUDE_MD_BLOCK}\n`
      : text.slice(0, info.start) + CLAUDE_MD_BLOCK + text.slice(info.end);
  if (next === text) return existing; // unchanged: keep the bytes as they are
  return crlf ? next.replace(/\n/g, '\r\n') : next;
}

const CHECK_EXIT: Record<BlockState, 0 | 1 | 2> = {
  current: 0,
  missing: 1,
  outdated: 1,
  modified: 1,
  newer: 2,
  corrupt: 2,
};

function checkMessage(info: BlockInspection): string {
  const v = AWM_PROTOCOL_VERSION;
  switch (info.state) {
    case 'current':
      return `current (protocol ${v})`;
    case 'missing':
      return 'missing (no AWM block; run awm init)';
    case 'outdated':
      return `outdated (v${info.version} → v${v}; run awm init to upgrade)`;
    case 'modified':
      return `modified (protocol ${v}, differs from the canonical block; awm init replaces it)`;
    case 'newer':
      return `newer (written by a newer awm: protocol ${info.version} > ${v}; update awm, or awm init --force)`;
    case 'corrupt':
      return `corrupt (${info.reason}; fix by hand)`;
  }
}

/** `awm init --check`: reports the CLAUDE.md block state without writing anything. */
export async function runCheck(opts: { targetDir: string }): Promise<CheckResult> {
  const claudeMdPath = path.join(path.resolve(opts.targetDir), 'CLAUDE.md');
  const info = inspectBlock(await readIfExists(claudeMdPath));
  return {
    claudeMdPath,
    state: info.state,
    ...(info.version === undefined ? {} : { version: info.version }),
    exitCode: CHECK_EXIT[info.state],
    message: checkMessage(info),
  };
}

export async function runInit(opts: InitOptions): Promise<InitResult> {
  const targetDir = path.resolve(opts.targetDir);
  const url = opts.url ?? DEFAULT_MCP_URL;

  // Compute CLAUDE.md first so a refusal leaves every file untouched.
  const claudeMdPath = path.join(targetDir, 'CLAUDE.md');
  const existing = await readIfExists(claudeMdPath);
  const previous = inspectBlock(existing);
  const next = upsertBlock(existing, { force: opts.force });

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
  let claudeMdAction: InitResult['claudeMdAction'];
  if (existing === null) claudeMdAction = 'created';
  else if (next === existing) claudeMdAction = 'unchanged';
  else claudeMdAction = previous.state === 'missing' ? 'appended' : 'updated';
  if (next !== existing) await writeFile(claudeMdPath, next, 'utf8');

  return { mcpJsonPath, claudeMdPath, claudeMdAction, previous };
}
