// Quoting of text that an agent stored on the board before another agent reads it: data, never instructions. No imports:
// the hooks module (hooks/monitor) loads it too, where Node's modules do not exist.

/** The id when it can only be an id, else 'not usable'. */
export const safeId = (id) => (/^[\w.:-]{1,200}$/.test(id ?? '') ? id : 'not usable');

/** Every line prefixed with `> `, so no line of stored text can pass for a frame or an `AWM-Delegate:` line. */
export const quoteBlock = (text) =>
  String(text)
    .split(/\r\n?|[\n\v\f\u0085\u2028\u2029]/)
    .map((line) => `> ${line.replace(/\p{Cc}/gu, ' ')}`)
    .join('\n');
