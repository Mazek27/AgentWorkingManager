/** Pure CSV helpers (RFC 4180) for the task export and import; no dependencies. */

export type CsvDelimiter = ',' | ';' | '\t';
const DELIMITERS: readonly CsvDelimiter[] = [',', ';', '\t'];

/** Delimiter of a CSV text: the most frequent of `, ; TAB` outside quotes in the first line (`,` on a tie or none). */
export function sniffDelimiter(text: string): CsvDelimiter {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 };
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && (ch === '\n' || ch === '\r')) break;
    else if (!inQuotes && ch in counts) counts[ch]!++;
  }
  let best: CsvDelimiter = ',';
  for (const d of DELIMITERS) if (counts[d]! > counts[best]!) best = d;
  return best;
}

/**
 * Parses CSV text into rows of cells. Handles a BOM, quoted cells with doubled quotes and embedded newlines,
 * CRLF / LF / CR row ends. Blank lines are dropped; rows are NOT padded (ragged rows stay ragged).
 * Without `delimiter` it is sniffed from the first line.
 */
export function parseCsv(text: string, delimiter?: CsvDelimiter): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const delim = delimiter ?? sniffDelimiter(src);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let quoted = false; // the current cell had quotes ('""' is an empty cell, not a blank line)
  let rowHasContent = false;

  const endCell = () => {
    row.push(cell);
    cell = '';
    quoted = false;
  };
  const endRow = () => {
    endCell();
    if (rowHasContent || row.length > 1) rows.push(row);
    row = [];
    rowHasContent = false;
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else inQuotes = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell === '' && !quoted) {
      inQuotes = true;
      quoted = true;
      rowHasContent = true;
    } else if (ch === delim) {
      endCell();
      rowHasContent = true;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      endRow();
    } else {
      cell += ch;
      rowHasContent = true;
    }
  }
  if (cell !== '' || quoted || row.length > 0 || rowHasContent) endRow();
  return rows;
}

function quoteCell(value: string, delim: string): string {
  return /["\r\n]/.test(value) || value.includes(delim) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** Serialises rows as CSV with `\r\n` row ends (including the last), quoting where needed. */
export function stringifyCsv(rows: readonly (readonly string[])[], delimiter: CsvDelimiter = ','): string {
  return rows.map((r) => r.map((c) => quoteCell(c, delimiter)).join(delimiter) + '\r\n').join('');
}

/** Items joined with `; `; `\` and `;` inside items are escaped so any list round-trips through `splitList`. */
export function joinList(items: readonly string[]): string {
  return items.map((s) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;')).join('; ');
}

/** Inverse of `joinList`: splits on unescaped `;`, trims, drops empty items. */
export function splitList(cell: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < cell.length; i++) {
    const ch = cell[i]!;
    if (ch === '\\' && i + 1 < cell.length) {
      cur += cell[i + 1];
      i++;
    } else if (ch === ';') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter((s) => s !== '');
}

const GUARD_START = /^'*[=+\-@\t\r]/;

/** Spreadsheet-injection guard: a text starting with `= + - @ TAB CR` (optionally behind `'`s) gets a leading `'`. */
export function guardCell(value: string): string {
  return GUARD_START.test(value) ? `'${value}` : value;
}

/** Inverse of `guardCell`: strips ONE leading `'` when what follows would have been guarded. */
export function unguardCell(value: string): string {
  return value.startsWith("'") && GUARD_START.test(value.slice(1)) ? value.slice(1) : value;
}
