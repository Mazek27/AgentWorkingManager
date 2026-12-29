// What to spawn for a command the plugin runs: the client binary (global-setup.mjs) with the command's name.
import { basename } from 'node:path';
import { BIN } from './client-env.mjs';

/** [exe, prefixArgs] for spawn / spawnSync; `script` is a command name or a path ending in `<name>.mjs`. */
export function command(script) {
  return [BIN, [basename(script, '.mjs')]];
}

/** The first two arguments of spawn / spawnSync for the command with `args`. */
export function argv(script, ...args) {
  const [exe, prefix] = command(script);
  return [exe, [...prefix, ...args]];
}
