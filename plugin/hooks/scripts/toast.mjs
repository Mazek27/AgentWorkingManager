// Desktop toast notifications (library, not a hook): used by the Notification hook (notify.mjs) and the awm-ask
// skill's CLI (scripts/awm-notify.mjs). Dependency-free; never throws.
// The text reaches the toast program only through the env vars AWM_TOAST_TITLE / AWM_TOAST_BODY (or, on Linux, as
// separate argv entries after `--`): it is never interpolated into a script or a shell string.
// AWM_NOTIFY=0 turns toasts off; AWM_TOAST_LOG=<file> appends one JSON line per toast instead of showing it (tests).
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const TITLE_MAX = 60;
const BODY_MAX = 240;

// C0 and C1 control characters (includes \t \r \n); `\s` below also collapses the Unicode line separators.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** One line of text: control characters become spaces, whitespace is collapsed, clipped to `max` with `…`. */
function clean(text, max) {
  const s = String(text ?? '')
    .replace(CONTROL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length <= max) return s;
  let cut = s.slice(0, max - 1);
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1); // never split a surrogate pair
  return `${cut.trimEnd()}…`;
}

/** `{ title, body }` cleaned for a toast: no control characters, collapsed whitespace, title <= 60, body <= 240 chars. */
export function toastText(title, body) {
  return { title: clean(title, TITLE_MAX), body: clean(body, BODY_MAX) };
}

/** Windows PowerShell 5.1 script: a ToastText02 toast with the text read from the env vars (fixed, no text in it). */
const WIN_SCRIPT = [
  "$ErrorActionPreference='Stop';",
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null;',
  '$x=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02);',
  "$n=$x.GetElementsByTagName('text');",
  '$n.Item(0).AppendChild($x.CreateTextNode($env:AWM_TOAST_TITLE)) > $null;',
  '$n.Item(1).AppendChild($x.CreateTextNode($env:AWM_TOAST_BODY)) > $null;',
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))",
].join('\n');
const WIN_ENCODED = Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64');

/**
 * The program that shows a toast on `platform`: `{ command, args, env }` (env = AWM_TOAST_TITLE / AWM_TOAST_BODY
 * with the cleaned text), or null for a platform without one. win32: powershell.exe -EncodedCommand (WinRT toast);
 * darwin: osascript `display notification`; linux: notify-send.
 */
export function toastCommand(platform, title, body) {
  const t = toastText(title, body);
  const env = { AWM_TOAST_TITLE: t.title, AWM_TOAST_BODY: t.body };
  if (platform === 'win32') {
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', WIN_ENCODED],
      env,
    };
  }
  if (platform === 'darwin') {
    return {
      command: 'osascript',
      args: [
        '-e',
        'display notification (system attribute "AWM_TOAST_BODY") with title (system attribute "AWM_TOAST_TITLE")',
      ],
      env,
    };
  }
  if (platform === 'linux') {
    return { command: 'notify-send', args: ['--app-name=AWM', '--', t.title, t.body], env };
  }
  return null;
}

/**
 * Shows a toast without waiting for it (a detached, hidden child that is unref'd; its `error` event is ignored).
 * Best effort: true means the toast program was started, not that a toast appeared. A program that is missing
 * (`notify-send`, `osascript`) only fails asynchronously, so it still gives true.
 * Returns false when AWM_NOTIFY=0, the platform has no toast program or spawning failed; true otherwise. With
 * AWM_TOAST_LOG set, appends `{"title","body"}` (cleaned) as one JSON line to that file instead. Never throws.
 */
export function showToast(title, body, { platform = process.platform, spawnFn = spawn } = {}) {
  try {
    if (process.env.AWM_NOTIFY === '0') return false;
    if (process.env.AWM_TOAST_LOG) {
      appendFileSync(process.env.AWM_TOAST_LOG, `${JSON.stringify(toastText(title, body))}\n`);
      return true;
    }
    const cmd = toastCommand(platform, title, body);
    if (!cmd) return false;
    const child = spawnFn(cmd.command, cmd.args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ...cmd.env },
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
