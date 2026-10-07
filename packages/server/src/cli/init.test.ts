import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLAUDE_MD_BLOCK, CLAUDE_MD_END, CLAUDE_MD_START } from './claude-md-block.js';
import { runInit } from './init.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'awm-init-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const count = (s: string, needle: string) => s.split(needle).length - 1;

describe('CLAUDE_MD_BLOCK', () => {
  it('asks for a unique agent name per concurrent session', () => {
    expect(CLAUDE_MD_BLOCK).toContain('unique to each concurrent session');
  });
});

describe('runInit', () => {
  it('merges .mcp.json and upserts a single CLAUDE.md block, idempotently', async () => {
    await writeFile(
      path.join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { other: { command: 'x' } }, extra: 1 }),
    );
    await writeFile(path.join(dir, 'CLAUDE.md'), '# My project\n\nExisting text.\n');

    await runInit({ targetDir: dir });
    const mcp1 = await readFile(path.join(dir, '.mcp.json'), 'utf8');
    const md1 = await readFile(path.join(dir, 'CLAUDE.md'), 'utf8');
    await runInit({ targetDir: dir });
    const mcp2 = await readFile(path.join(dir, '.mcp.json'), 'utf8');
    const md2 = await readFile(path.join(dir, 'CLAUDE.md'), 'utf8');

    expect(mcp2).toBe(mcp1);
    expect(md2).toBe(md1);
    expect(mcp1.endsWith('\n')).toBe(true);

    const cfg = JSON.parse(mcp1);
    expect(cfg.extra).toBe(1);
    expect(cfg.mcpServers.other).toEqual({ command: 'x' });
    expect(cfg.mcpServers.awm).toEqual({ type: 'http', url: 'http://localhost:4000/mcp' });

    expect(md1.startsWith('# My project\n\nExisting text.\n\n')).toBe(true);
    expect(count(md1, CLAUDE_MD_START)).toBe(1);
    expect(count(md1, CLAUDE_MD_END)).toBe(1);
    expect(md1).toContain(CLAUDE_MD_BLOCK);
  });

  it('creates files from scratch and honours a custom url', async () => {
    const result = await runInit({ targetDir: dir, url: 'http://localhost:4999/mcp' });
    expect(result.claudeMdAction).toBe('created');
    const cfg = JSON.parse(await readFile(path.join(dir, '.mcp.json'), 'utf8'));
    expect(cfg.mcpServers.awm.url).toBe('http://localhost:4999/mcp');
    const md = await readFile(path.join(dir, 'CLAUDE.md'), 'utf8');
    expect(md).toBe(`${CLAUDE_MD_BLOCK}\n`);
  });

  it('replaces an outdated block between the markers and keeps surrounding text', async () => {
    await writeFile(
      path.join(dir, 'CLAUDE.md'),
      `before\n\n${CLAUDE_MD_START}\nold stuff\n${CLAUDE_MD_END}\n\nafter\n`,
    );
    const result = await runInit({ targetDir: dir });
    expect(result.claudeMdAction).toBe('updated');
    const md = await readFile(path.join(dir, 'CLAUDE.md'), 'utf8');
    expect(md).not.toContain('old stuff');
    expect(md.startsWith('before\n\n')).toBe(true);
    expect(md.endsWith('\n\nafter\n')).toBe(true);
    expect(count(md, CLAUDE_MD_START)).toBe(1);
  });
});
