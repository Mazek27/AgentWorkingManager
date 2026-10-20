import type { NoteVersion } from '@awm/shared';

/** Lines and characters shown in a collapsed history entry. */
export const PREVIEW_LINES = 2;
export const PREVIEW_CHARS = 240;

/**
 * Plain-text preview of a notes version: the first `lines` non-blank lines (trimmed at the end), cut to `chars`
 * characters. `truncated` is true when anything was left out, so the UI can offer "Show all".
 */
export function notePreview(
  body: string,
  lines: number = PREVIEW_LINES,
  chars: number = PREVIEW_CHARS,
): { text: string; truncated: boolean } {
  const all = body
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== '');
  let text = all.slice(0, lines).join('\n');
  let truncated = all.length > lines;
  if (text.length > chars) {
    text = `${text.slice(0, chars - 1).trimEnd()}…`;
    truncated = true;
  } else if (truncated) {
    text = `${text}…`;
  }
  return { text, truncated };
}

/** Who replaced the text: the agent's name, else the named user (CONTRACT "Users"), else the anonymous human of the UI. */
export function replacedByLabel(version: Pick<NoteVersion, 'agentId' | 'agentName' | 'userName'>): string {
  if (version.agentName) return version.agentName;
  if (!version.agentId && version.userName) return version.userName;
  return version.agentId ? 'an agent' : 'you (UI)';
}

/** True when restoring `body` would not change the notes (ignoring surrounding whitespace). */
export function isSameAsCurrent(body: string, current: string | null | undefined): boolean {
  return body.trim() === (current ?? '').trim();
}
