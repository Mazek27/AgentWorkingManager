import { projectRoots } from '@awm/shared';
import type { LinkProject } from './repo';
import { blobHref, repoBase } from './repo';

/**
 * "Open linked files in my editor": per-browser preference (like `lib/notify.ts`), the preset table and the pure
 * URL building. The hook in `hooks/useEditorPrefs.ts` wires the prefs to React.
 */

export const EDITOR_PREFS_KEY = 'awm.editor.v1';

export type EditorGroup = 'Editors' | 'JetBrains' | 'Other';

/** How a preset builds its URL. */
export type EditorSpec =
  /** `<scheme>://file/<abs path>` (VS Code family, Zed). */
  | { kind: 'file-uri'; scheme: string }
  /** JetBrains Toolbox: `jetbrains://<tool>/navigate/reference?project=<project>&path=<rel path>`. */
  | { kind: 'jetbrains'; tool: string }
  | { kind: 'sublime' }
  /** The host-aware blob view of the repository. */
  | { kind: 'repo' }
  | { kind: 'none' }
  | { kind: 'custom' };

export interface EditorPreset {
  id: string;
  label: string;
  group: EditorGroup;
  /** One line under the select. */
  hint: string;
  spec: EditorSpec;
}

const fileUri = (id: string, label: string, scheme: string): EditorPreset => ({
  id,
  label,
  group: 'Editors',
  hint: `Opens the file through the ${scheme}:// URL handler of ${label}; needs the project root path for relative files.`,
  spec: { kind: 'file-uri', scheme },
});

const JB_HINT =
  'Needs the JetBrains Toolbox app installed and running (it handles jetbrains:// links; the JetBrains Daemon alone is not enough) and the project root path; the IDE matches the project by name, which is its folder name unless renamed in the IDE.';
const jetbrains = (id: string, label: string, tool: string): EditorPreset => ({
  id,
  label: `${label} (JetBrains Toolbox)`,
  group: 'JetBrains',
  hint: JB_HINT,
  spec: { kind: 'jetbrains', tool },
});

/**
 * The presets, in select order. Add an editor by adding a row (`fileUri(...)` for `<scheme>://file/<abs>` handlers).
 * JetBrains tool tags: idea, pycharm, web-storm, php-storm, goland, rd (Rider), clion, rubymine, rustrover. JetBrains
 * does not document the Toolbox URL scheme (TBX-3965). All tags except rustrover match the IDE's own "Copy Toolbox
 * link" action (`IDE_TAGS` in `com.intellij.ide.actions.CopyTBXReferenceAction`, checked in PyCharm 2025.3), which
 * builds the same `jetbrains://<tool>/navigate/reference?project=<IDE project name>&path=<rel path>` form; rustrover
 * is missing there (still in WebStorm 2026.2) and comes from the community list
 * github.com/alanhe421/jetbrains-url-schemes. Verified end to end through a real JetBrains Toolbox install: the PyCharm
 * preset link opened the file and the rustrover tag works too. Toolbox passes the URL to the IDE launcher:
 * `webstorm64.exe "jetbrains://web-storm/navigate/reference?project=X&path=a.yml"` opened the file in a running
 * WebStorm 2025.3. Without Toolbox, the JetBrains Daemon (`jetbrainsd` 0.8, Linux, snap WebStorm 2026.2) takes the
 * `jetbrains:` scheme but logs "Nowhere to forward the URI" and nothing opens: these presets need Toolbox.
 */
export const EDITOR_PRESETS = [
  fileUri('vscode', 'VS Code', 'vscode'),
  fileUri('vscode-insiders', 'VS Code Insiders', 'vscode-insiders'),
  fileUri('vscodium', 'VSCodium', 'vscodium'),
  fileUri('cursor', 'Cursor', 'cursor'),
  fileUri('windsurf', 'Windsurf', 'windsurf'),
  fileUri('zed', 'Zed', 'zed'),
  jetbrains('idea', 'IntelliJ IDEA', 'idea'),
  jetbrains('pycharm', 'PyCharm', 'pycharm'),
  jetbrains('webstorm', 'WebStorm', 'web-storm'),
  jetbrains('phpstorm', 'PhpStorm', 'php-storm'),
  jetbrains('goland', 'GoLand', 'goland'),
  jetbrains('rider', 'Rider', 'rd'),
  jetbrains('clion', 'CLion', 'clion'),
  jetbrains('rubymine', 'RubyMine', 'rubymine'),
  jetbrains('rustrover', 'RustRover', 'rustrover'),
  {
    id: 'sublime',
    label: 'Sublime Text',
    group: 'Editors',
    hint: 'Needs a subl:// URL handler installed (e.g. a "subl protocol" helper); opens the absolute path.',
    spec: { kind: 'sublime' },
  },
  {
    id: 'repo',
    label: 'Repository (web)',
    group: 'Other',
    hint: 'Opens the file on the repository host (GitHub, GitLab, Bitbucket, Codeberg/Gitea/Forgejo, recognised by hostname); needs the Repository URL in Settings → General and a path inside the project root.',
    spec: { kind: 'repo' },
  },
  {
    id: 'none',
    label: 'None (plain text)',
    group: 'Other',
    hint: 'Files are shown as plain text, without a link.',
    spec: { kind: 'none' },
  },
  {
    id: 'custom',
    label: 'Custom URL template',
    group: 'Other',
    hint: 'Build the link yourself with the placeholders below.',
    spec: { kind: 'custom' },
  },
] as const satisfies readonly EditorPreset[];

export type EditorId = (typeof EDITOR_PRESETS)[number]['id'];

export const EDITOR_IDS: readonly EditorId[] = EDITOR_PRESETS.map((p) => p.id);

export const presetOf = (id: EditorId): EditorPreset => EDITOR_PRESETS.find((p) => p.id === id) ?? EDITOR_PRESETS[0];

export const CUSTOM_PLACEHOLDERS = [
  { name: '{path}', text: 'absolute path with forward slashes (C:/repo/src/a.ts)' },
  { name: '{relPath}', text: 'path relative to the project root (src/a.ts)' },
  { name: '{project}', text: 'last folder of the project root path' },
  { name: '{repo}', text: 'repository URL' },
] as const;

export interface EditorPrefs {
  editor: EditorId;
  /** Used by the `custom` preset. */
  customTemplate: string;
}

export const DEFAULT_EDITOR_PREFS: EditorPrefs = { editor: 'vscode', customTemplate: '' };

export const MAX_TEMPLATE_LENGTH = 500;

const isEditorId = (v: unknown): v is EditorId =>
  typeof v === 'string' && (EDITOR_IDS as readonly string[]).includes(v);

/** Parses stored prefs: invalid JSON / unknown editor id -> defaults, a mistyped template -> ''. */
export function parseEditorPrefs(raw: string | null | undefined): EditorPrefs {
  let data: unknown;
  try {
    data = raw ? JSON.parse(raw) : undefined;
  } catch {
    data = undefined;
  }
  const d = typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  return {
    editor: isEditorId(d.editor) ? d.editor : DEFAULT_EDITOR_PREFS.editor,
    customTemplate: typeof d.customTemplate === 'string' ? d.customTemplate.slice(0, MAX_TEMPLATE_LENGTH) : '',
  };
}

export type EditorStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** Reads prefs; any storage failure (blocked, private mode, no localStorage) gives the defaults. */
export function loadEditorPrefs(storage?: EditorStorage): EditorPrefs {
  try {
    return parseEditorPrefs((storage ?? localStorage).getItem(EDITOR_PREFS_KEY));
  } catch {
    return parseEditorPrefs(null);
  }
}

/** Stores prefs; returns false when storage failed. */
export function saveEditorPrefs(prefs: EditorPrefs, storage?: EditorStorage): boolean {
  try {
    (storage ?? localStorage).setItem(EDITOR_PREFS_KEY, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const normalize = (p: string) => p.replace(/\\/g, '/');
const isAbsolute = (p: string) => p.startsWith('/') || /^[A-Za-z]:\//.test(p);

/** `encodeURIComponent` per segment: keeps `/` and a leading drive `C:`. */
export function encodePath(path: string): string {
  return path
    .split('/')
    .map((s, i) => (i === 0 && /^[A-Za-z]:$/.test(s) ? s : encodeURIComponent(s)))
    .join('/');
}

export interface ResolvedPath {
  /** Absolute path with forward slashes, or null (relative file and no root path). */
  abs: string | null;
  /** Path relative to the project root, or null (absolute file outside the root / no root path). */
  rel: string | null;
  /** Last folder of the root path. */
  project: string | null;
}

/** The root path normalised (backslashes -> `/`, trailing slashes trimmed; `''` for `/`), or null without one. */
const rootOf = (rootPath: string | null | undefined): string | null =>
  rootPath?.trim() ? normalize(rootPath.trim()).replace(/\/+$/, '') : null;

/** Collapses `.` / `..` / empty segments; `escaped` is true when a `..` climbs above the start. */
function collapse(path: string): { parts: string[]; escaped: boolean } {
  const parts: string[] = [];
  let escaped = false;
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length > 0) parts.pop();
      else escaped = true;
    } else parts.push(seg);
  }
  return { parts, escaped };
}

/**
 * Absolute and root-relative form of a linked file (relative or absolute, `/` or `\`), given the project root.
 * `.` / `..` segments are normalised first. A relative path that climbs above the root gets `rel = null` and
 * `abs = null`; an absolute one is clamped at the filesystem root and only gets a `rel` when it stays inside the root.
 */
export function resolvePath(path: string, rootPath: string | null | undefined): ResolvedPath {
  const p = normalize(path.trim());
  const root = rootOf(rootPath);
  const project = root ? (root.split('/').filter(Boolean).pop() ?? null) : null;
  if (!isAbsolute(p)) {
    const { parts, escaped } = collapse(p);
    if (escaped) return { abs: null, rel: null, project };
    const rel = parts.join('/');
    return { abs: root === null ? null : `${root}/${rel}`, rel, project };
  }
  const drive = /^[A-Za-z]:\//.test(p) ? p.slice(0, 2) : '';
  const abs = `${drive}/${collapse(p.slice(drive.length)).parts.join('/')}`;
  let rel: string | null = null;
  if (root !== null) {
    const insensitive = /^[A-Za-z]:/.test(root);
    const prefix = `${root}/`;
    const starts = insensitive ? abs.toLowerCase().startsWith(prefix.toLowerCase()) : abs.startsWith(prefix);
    if (starts) rel = abs.slice(prefix.length) || null;
  }
  return { abs, rel, project };
}

/** True when this browser runs on Windows (picks the drive-letter root of a project with several roots). */
export function isWindowsClient(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  return /win/i.test(nav.userAgentData?.platform || nav.platform || '');
}

const isWindowsRootPath = (r: string) => /^[A-Za-z]:/.test(r.trim()) || /^[\\/]{2}/.test(r.trim());

/**
 * The project root to resolve `path` against (CONTRACT "Root paths"): for an absolute path the longest root that
 * contains it; otherwise the first root of this browser's OS (drive-letter / UNC on Windows, POSIX elsewhere), else
 * the first root. Null without roots.
 */
export function rootFor(path: string, roots: readonly string[], windows: boolean): string | null {
  if (roots.length === 0) return null;
  const p = normalize(path.trim());
  if (isAbsolute(p)) {
    let best: string | null = null;
    let bestLen = -1;
    for (const r of roots) {
      const root = rootOf(r);
      if (root === null) continue;
      const prefix = `${root}/`;
      const insensitive = /^[A-Za-z]:/.test(root);
      const inside = insensitive ? p.toLowerCase().startsWith(prefix.toLowerCase()) : p.startsWith(prefix);
      if (inside && root.length > bestLen) {
        best = r;
        bestLen = root.length;
      }
    }
    if (best !== null) return best;
  }
  return roots.find((r) => isWindowsRootPath(r) === windows) ?? roots[0]!;
}

// ---------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------

/** `href` = link target, or null (plain text) with the `reason` to show. */
export type FileLink = { href: string; reason: null } | { href: null; reason: string };

const ROOT_HINT = 'Set the project root path in Settings → General';
const REPO_HINT = 'Set the Repository URL in Settings → General';
const OUTSIDE = 'this file is outside the project root path';

const BLOCKED_SCHEMES = new Set(['javascript', 'data', 'vbscript']);

/** The URL scheme (lower case) of `url` as a browser reads it (control chars and spaces ignored), or null. */
export function schemeOf(url: string): string | null {
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(url.replace(/[\u0000-\u0020\u007f]/g, ''));
  return m ? m[1]!.toLowerCase() : null;
}

/** True for http(s) links (opened in a new tab); editor schemes are plain same-tab links. */
export const isWebHref = (href: string) => /^https?:/i.test(href);

const ok = (href: string): FileLink => ({ href, reason: null });
const plain = (reason: string): FileLink => ({ href: null, reason });

const PLACEHOLDER = /\{(path|relPath|project|repo)\}/g;

function customLink(template: string, r: ResolvedPath, project: LinkProject | undefined): FileLink {
  const tpl = template.trim();
  if (!tpl) return plain('Enter a URL template in Settings → Editor.');
  const values: Record<string, string | null> = {
    path: r.abs === null ? null : encodePath(r.abs),
    relPath: r.rel === null ? null : encodePath(r.rel),
    project: r.project === null ? null : encodeURIComponent(r.project),
    // Already a normalised http(s) URL: inserted as is.
    repo: repoBase(project),
  };
  const reasons: Record<string, string> = {
    path: `${ROOT_HINT} to fill {path}.`,
    relPath: `{relPath} needs a path inside the project root (${ROOT_HINT}; ${OUTSIDE}).`,
    project: `${ROOT_HINT} to fill {project}.`,
    repo: `${REPO_HINT} to fill {repo}.`,
  };
  const missing: string[] = [];
  const href = tpl.replace(PLACEHOLDER, (_m, name: string) => {
    const v = values[name] ?? null;
    if (v === null) missing.push(reasons[name]!);
    return v ?? '';
  });
  if (missing.length > 0) return plain(missing[0]!);
  const scheme = schemeOf(href);
  if (!scheme) return plain('The URL template must start with a scheme such as myeditor://.');
  if (BLOCKED_SCHEMES.has(scheme)) return plain(`The URL scheme ${scheme}: is not allowed.`);
  return ok(href.replace(/[\u0000-\u001f\u007f]/g, ''));
}

/**
 * Link target of a linked file for the chosen editor, or why there is none. `path` is repo-relative or absolute
 * (`/x`, `C:/x`, `C:\x`). With several project roots (`rootPaths`) the one for this browser's OS is used (`rootFor`).
 */
export function fileLink(
  path: string,
  project: LinkProject | undefined,
  prefs: EditorPrefs = DEFAULT_EDITOR_PREFS,
  windows: boolean = isWindowsClient(),
): FileLink {
  const preset = presetOf(prefs.editor);
  const { spec } = preset;
  const roots = projectRoots({ rootPath: project?.rootPath ?? null, rootPaths: project?.rootPaths });
  const r = resolvePath(path, rootFor(path, roots, windows));
  switch (spec.kind) {
    case 'none':
      return plain('Editor links are off (Settings → Editor).');
    case 'custom':
      return customLink(prefs.customTemplate, r, project);
    case 'file-uri':
      if (r.abs === null) return plain(`${ROOT_HINT} to open files in ${preset.label}.`);
      return ok(`${spec.scheme}://file${r.abs.startsWith('/') ? '' : '/'}${encodePath(r.abs)}`);
    case 'sublime':
      if (r.abs === null) return plain(`${ROOT_HINT} to open files in ${preset.label}.`);
      return ok(`subl://open?url=file://${r.abs.startsWith('/') ? '' : '/'}${encodePath(r.abs)}`);
    case 'jetbrains':
      if (r.project === null) return plain(`${ROOT_HINT} to open files in ${preset.label}.`);
      if (r.rel === null) return plain(`${preset.label} needs a path inside the project root, but ${OUTSIDE}.`);
      return ok(
        `jetbrains://${spec.tool}/navigate/reference?project=${encodeURIComponent(r.project)}&path=${encodePath(r.rel)}`,
      );
    case 'repo': {
      if (!repoBase(project)) return plain(`${REPO_HINT} to link files to the repository.`);
      if (r.rel === null) {
        return plain(
          project?.rootPath
            ? `Repository links need a path inside the project root, but ${OUTSIDE}.`
            : `${ROOT_HINT} to link files to the repository.`,
        );
      }
      const href = blobHref(r.rel, project);
      return href ? ok(href) : plain(`${REPO_HINT} to link files to the repository.`);
    }
  }
}
