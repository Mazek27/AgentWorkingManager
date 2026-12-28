// The command line of scripts/parity.mjs: its own flags out, everything else to vitest (or load.ts) in order.
export function parseParityArgs(args) {
  const rest = [];
  let target;
  let load = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--target') target = args[++i];
    else if (args[i] === '--record')
      rest.push('--update=all'); // '=': a bare -u takes the next argument as its value
    else if (args[i] === '--load') load = true;
    else rest.push(args[i]);
  }
  const record = rest.some((x) => /^(-u|--update)/.test(x)); // vitest's own spelling counts too
  return { target, load, record, rest };
}
