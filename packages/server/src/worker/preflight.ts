/**
 * Checks before `awm worker` registers anything (task plan.md §3 "Preflight"). Each failure is a usage error
 * (`CliError(..., 2)`) whose message says what to do. The server checks come first and stop at the first failure
 * (the later ones need the project); the local checks (git, claude, plugin, gh) are collected into one message.
 */
import path from 'node:path';
import type { LabelWithCount, ProjectWithCounts } from '@awm/shared';
import { CliError } from '../cli/client.js';
import { pickProject } from '../cli/resolve.js';
import { httpStatus } from './api.js';
import { resolveGhToken, resolvePluginDir } from './sandbox.js';
import type { WorkerDeps, WorkerOptions } from './types.js';

export interface PreflightResult {
  project: ProjectWithCounts;
  label: LabelWithCount;
  /** The review gate was off and `--set-review-gate` turned it on. */
  reviewGateSet: boolean;
  /** Docker sandbox: the GitHub token resolved on the host (injected as GH_TOKEN); undefined = none / no sandbox. */
  ghToken?: string;
  /** Docker sandbox: the repo's object database (`<git common dir>/objects`), mounted read-only; undefined = no sandbox. */
  gitObjects?: string;
}

function fail(message: string): never {
  throw new CliError(message, 2);
}

/** Path of Claude Code's plugin registry (`$CLAUDE_CONFIG_DIR` or `~/.claude`). */
export function installedPluginsPath(env: Record<string, string | undefined>, homedir: string): string {
  return path.join(env.CLAUDE_CONFIG_DIR?.trim() || path.join(homedir, '.claude'), 'plugins', 'installed_plugins.json');
}

/** Whether the registry text lists `awm@awm` (format v2: `{plugins: {"awm@awm": [...]}}`). */
export function registryHasAwm(text: string | null): boolean {
  if (!text) return false;
  try {
    const parsed = JSON.parse(text) as { plugins?: Record<string, unknown> };
    const entry = parsed.plugins?.['awm@awm'];
    return Array.isArray(entry) ? entry.length > 0 : entry !== undefined && entry !== null;
  } catch {
    return false;
  }
}

export async function preflight(opts: WorkerOptions, deps: WorkerDeps): Promise<PreflightResult> {
  const { api } = deps;
  // 1. Server reachable (apiCall already maps a network failure to exit 2 with a start hint).
  await api.health();
  // 2. The workers routes exist.
  try {
    await api.listWorkers();
  } catch (err) {
    if (httpStatus(err) === 404)
      fail(
        `The AWM server at ${api.baseUrl} has no /api/workers route: update the server (node scripts/deploy.mjs) before running awm worker.`,
      );
    throw err;
  }
  // 3. Project.
  const projects = await api.projects();
  const project = pickProject(projects, { cwd: opts.root, env: deps.env }, opts.project);
  if (!project) {
    const known = projects.map((p) => p.name).join(', ') || '(none)';
    fail(
      opts.project
        ? `Unknown AWM project "${opts.project}". Known: ${known}`
        : `No AWM project for ${opts.root}; pass --project <name>. Known: ${known}`,
    );
  }
  const proj = project;
  // 4. Marker label.
  const labels = await api.labels(proj.id);
  const label = labels.find((l) => l.name.toLowerCase() === opts.label.toLowerCase());
  if (!label) {
    fail(
      `Label "${opts.label}" does not exist in project ${proj.name}: create it in Settings > Labels, or pass --label <name>.`,
    );
  }
  // 5. Review gate: a worker stops at in_review, which only exists with the gate on.
  let reviewGateSet = false;
  if (!proj.reviewRequired) {
    if (!opts.setReviewGate) {
      fail(
        `Project ${proj.name} has no review gate: awm worker stops its tasks at in_review, so a human must approve them. ` +
          'Turn it on in Settings > Review gate, or pass --set-review-gate.',
      );
    }
    if (!opts.dryRun) {
      await api.setReviewGate(proj.id);
      reviewGateSet = true;
      deps.log(`review gate turned on for project ${proj.name}`);
    }
  }
  // 6. Local checks, collected.
  const problems: string[] = [];
  if (!(await deps.git.isRepo(opts.root))) {
    problems.push(`${opts.root} is not a git repository (pass --root <repo>)`);
  } else if (!(await deps.git.hasRemote(opts.root, 'origin'))) {
    problems.push(`${opts.root} has no remote "origin"`);
  } else {
    try {
      if (!(await deps.git.remoteHasBranch(opts.root, opts.base)))
        problems.push(`origin has no branch "${opts.base}" (pass --base <branch>)`);
    } catch (err) {
      problems.push((err as Error).message);
    }
  }
  let ghToken: string | undefined;
  let gitObjects: string | undefined;
  if (opts.sandbox === 'docker') {
    ({ ghToken, gitObjects } = await sandboxChecks(opts, deps, problems));
  } else {
    const claude = await deps.exec(opts.claudeBin, ['--version'], { timeoutMs: 30_000 });
    if (claude.code !== 0) {
      problems.push(
        `"${opts.claudeBin} --version" failed: ${(claude.stderr || claude.stdout).trim() || `exit ${claude.code}`} (install Claude Code or pass --claude-bin)`,
      );
    }
  }
  if (opts.pluginDir) {
    if (!deps.fs.exists(opts.pluginDir)) problems.push(`--plugin-dir ${opts.pluginDir} does not exist`);
  } else {
    const registry = installedPluginsPath(deps.env, deps.homedir);
    if (!registryHasAwm(deps.fs.readText(registry))) {
      problems.push(
        `the AWM plugin (awm@awm) is not installed (${registry}): install it, or pass --plugin-dir <awm>/plugin`,
      );
    } else if (opts.sandbox === 'docker') {
      const dir = resolvePluginDir(opts, deps);
      if (!dir || !deps.fs.exists(dir))
        problems.push(
          `the installed AWM plugin directory${dir ? ` ${dir}` : ''} does not exist: reinstall the plugin, or pass --plugin-dir <awm>/plugin`,
        );
    }
  }
  if (opts.pr === 'github' && opts.sandbox !== 'docker') {
    const gh = await deps.exec(opts.ghBin, ['auth', 'status'], { timeoutMs: 30_000 });
    if (gh.code !== 0) {
      problems.push(
        `"${opts.ghBin} auth status" failed: ${(gh.stderr || gh.stdout).trim().split('\n')[0] || `exit ${gh.code}`} (run gh auth login, or pass --pr none)`,
      );
    }
  }
  if (problems.length) fail(`awm worker preflight failed:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  return {
    project: proj,
    label,
    reviewGateSet,
    ...(ghToken ? { ghToken } : {}),
    ...(gitObjects ? { gitObjects } : {}),
  };
}

/** Docker-mode checks: the docker CLI and image, a Claude credential, a GitHub token. Returns the GitHub token and the object database to mount. */
async function sandboxChecks(
  opts: WorkerOptions,
  deps: WorkerDeps,
  problems: string[],
): Promise<{ ghToken: string | undefined; gitObjects: string | undefined }> {
  const docker = await deps.exec(opts.dockerBin, ['version'], { timeoutMs: 30_000 });
  if (docker.code !== 0) {
    problems.push(
      `"${opts.dockerBin} version" failed: ${(docker.stderr || docker.stdout).trim().split('\n')[0] || `exit ${docker.code}`} (is docker installed and running? pass --docker-bin)`,
    );
  } else {
    const image = await deps.exec(opts.dockerBin, ['image', 'inspect', opts.sandboxImage], { timeoutMs: 30_000 });
    if (image.code !== 0) {
      problems.push(
        `docker image ${opts.sandboxImage} not found: build it with "docker build -f deploy/Dockerfile.worker -t awm-worker:local deploy", or pass --sandbox-image`,
      );
    }
  }
  // The sandbox mounts the object database read-only (the clone's alternates); `--root` may be a linked worktree.
  const gitObjects = (await deps.git.objectsDir(opts.root)) ?? undefined;
  if (!gitObjects) problems.push(`--root ${opts.root} is not a git repository with an object database`);
  if (!deps.env.ANTHROPIC_API_KEY?.trim() && !deps.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
    problems.push(
      'the sandbox needs a Claude credential: set ANTHROPIC_API_KEY, or CLAUDE_CODE_OAUTH_TOKEN (run "claude setup-token")',
    );
  }
  const ghToken = await resolveGhToken(deps.env, deps.exec, opts.ghBin);
  if (!ghToken && opts.pr === 'github') {
    problems.push(
      `the sandbox needs a GitHub token for --pr github: set GH_TOKEN, or run gh auth login ("${opts.ghBin} auth token" returned none)`,
    );
  }
  return { ghToken, gitObjects };
}
