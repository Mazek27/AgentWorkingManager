#!/usr/bin/env node
// Helper of the /awm:awm-ask skill: shows one desktop toast (best effort) and prints {"shown":true|false}.
// Always exit 0, except 1 for bad usage. AWM_NOTIFY=0 turns toasts off (prints {"shown":false}).
// Dependency-free Node >= 20 ESM; the toast code is shared with the Notification hook (hooks/scripts/toast.mjs).
import { showToast } from '../hooks/scripts/toast.mjs';
import { UsageError, parseArgs, runCli } from './lib/cli.mjs';

const USAGE = 'usage: node awm-notify.mjs --title <text> --message <text>';

await runCli('awm-notify', USAGE, async (argv) => {
  const args = parseArgs(argv, { values: ['title', 'message'] });
  if (!args.title) throw new UsageError('--title is required');
  if (!args.message) throw new UsageError('--message is required');
  if (args._.length > 0) throw new UsageError(`unexpected argument ${args._[0]}`);
  return { shown: showToast(args.title, args.message) };
});
