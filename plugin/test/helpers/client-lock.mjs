// The Node side of client-lock.test.mjs: the functions of park.mjs in the shapes of crates/awm-client/examples/probe/lock.rs.
import * as lib from '../../scripts/lib/park.mjs';

export { beat, findAgent, liveWait, releaseWait } from '../../scripts/lib/park.mjs';

export function redactAll(agent, mapping, texts) {
  const redact = lib.redactor(agent, mapping);
  return texts.map((t) => Buffer.from(redact(t)).toString()); // half a character as it is written: U+FFFD
}

export function claimWait(agent, release) {
  const first = lib.claimWait(agent);
  const mine = lib.liveWait(agent) === process.pid;
  if (release) lib.releaseWait(agent);
  return [first, mine];
}

export async function parkAndEnd(options) {
  const record = lib.park('tag', options);
  await record.end();
  await record.end();
}
