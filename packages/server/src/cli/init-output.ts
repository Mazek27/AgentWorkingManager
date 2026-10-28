import { AWM_PROTOCOL_VERSION } from '@awm/shared';
import type { CheckResult, InitResult, RemoveAction, RemoveResult } from './init.js';

/** The console lines of `awm init`, `--check` and `--remove` (pure, so tests can assert them). */

export function removeLabel(action: RemoveAction, what: string): string {
  if (action === 'absent') return `no ${what} (nothing to remove)`;
  return action === 'deleted' ? `removed ${what}; file deleted (nothing else left)` : `removed ${what}`;
}

export function checkLines(check: CheckResult): string[] {
  return [
    `${check.claudeMdPath}: ${check.message}`,
    `${check.settingsPath}: ${check.hooks.message}`,
    `${check.settingsPath}: ${check.statusline.message}`,
    `${check.mcpJsonPath}: ${check.tokenHeader.message}`,
    `${check.repoSettings.path}: ${check.repoSettings.message}`,
  ];
}

export function removeLines(removed: RemoveResult): string[] {
  const repoLabel = { deleted: 'removed default repo settings', kept: 'kept (modified)', absent: 'nothing to remove' }[
    removed.repoSettings
  ];
  return [
    `${removed.mcpJsonPath}: ${removeLabel(removed.mcpJson, 'mcpServers.awm')}`,
    `${removed.claudeMdPath}: ${removeLabel(removed.claudeMd, 'AWM block')}`,
    `${removed.settingsPath}: ${removeLabel(removed.settings, 'AWM hooks/statusline')}`,
    `${removed.repoSettingsPath}: ${repoLabel}`,
    `${removed.projectSettingsPath}: ${removeLabel(removed.projectSettings, 'AWM permissions')}`,
  ];
}

export function initLines(result: InitResult, url: string): string[] {
  const out: string[] = [];
  const { previous } = result;
  out.push(
    `Wrote ${result.mcpJsonPath} (mcpServers.awm -> ${url}; ${result.tokenHeader.message.replace(/^mcpServers\.awm /, '')})`,
  );
  out.push(
    `${result.claudeMdAction === 'unchanged' ? 'Unchanged' : `Wrote (${result.claudeMdAction})`} ${result.claudeMdPath}`,
  );
  if (previous.state === 'outdated')
    out.push(`Upgraded AWM block: protocol v${previous.version} -> v${AWM_PROTOCOL_VERSION}`);
  if (previous.state === 'modified') out.push('replaced locally modified block');
  if (previous.state === 'newer')
    out.push(`Downgraded AWM block (--force): protocol v${previous.version} -> v${AWM_PROTOCOL_VERSION}`);
  const scripts = result.hookScripts.join(', ');
  switch (result.hooksAction) {
    case 'created':
    case 'updated':
      out.push(
        `Wrote (${result.hooksAction}) ${result.settingsPath} (AWM hooks: ${scripts}); start a new Claude Code session to load them`,
      );
      break;
    case 'unchanged':
      out.push(`Unchanged ${result.settingsPath} (AWM hooks: ${scripts})`);
      break;
    case 'removed':
      out.push(`Removed the AWM hooks from ${result.settingsPath}`);
      break;
    case 'skipped':
      break;
  }
  switch (result.statuslineAction) {
    case 'created':
    case 'updated':
      out.push(
        `Wrote (${result.statuslineAction}) ${result.settingsPath} (AWM statusline); start a new Claude Code session to load it`,
      );
      break;
    case 'unchanged':
      out.push(`Unchanged ${result.settingsPath} (AWM statusline)`);
      break;
    case 'removed':
      out.push(`Removed the AWM statusline from ${result.settingsPath}`);
      break;
    case 'custom':
    case 'skipped':
      break; // custom: the warning below says it
  }
  if (result.repoSettingsAction === 'created') {
    out.push(`Wrote (created) ${result.repoSettingsPath} (AWM plugin repo settings; commit it to share them)`);
  } else if (result.repoSettingsAction === 'kept') {
    out.push(`Kept ${result.repoSettingsPath}`);
  }
  if (result.permissionsAction === 'created' || result.permissionsAction === 'updated') {
    out.push(
      `Wrote (${result.permissionsAction}) ${result.projectSettingsPath} (permissions.allow: AWM board tools; commit it to share them)`,
    );
  } else if (result.permissionsAction === 'unchanged') {
    out.push(`Unchanged ${result.projectSettingsPath} (permissions.allow: AWM board tools)`);
  }
  for (const w of result.warnings) out.push(`warning: ${w}`);
  return out;
}
