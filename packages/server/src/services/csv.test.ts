import { describe, expect, it } from 'vitest';
import { guardCell, joinList, parseCsv, sniffDelimiter, splitList, stringifyCsv, unguardCell } from './csv.js';

describe('parseCsv', () => {
  it('parses plain rows with LF, CRLF and CR', () => {
    expect(parseCsv('a,b\n1,2')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(parseCsv('a,b\r\n1,2\r\n')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(parseCsv('a,b\r1,2\r')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('handles quotes, doubled quotes and embedded newlines and delimiters', () => {
    expect(parseCsv('a,b\n"x, ""y""","l1\nl2"\n')).toEqual([
      ['a', 'b'],
      ['x, "y"', 'l1\nl2'],
    ]);
    expect(parseCsv('"a\r\nb",c')).toEqual([['a\r\nb', 'c']]);
  });

  it('strips a BOM and ignores blank lines', () => {
    expect(parseCsv('﻿a,b\n\n1,2\n\n')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('keeps empty cells, quoted empty cells and ragged rows', () => {
    expect(parseCsv('a,b,c\n1,,3\n4\n"",x')).toEqual([['a', 'b', 'c'], ['1', '', '3'], ['4'], ['', 'x']]);
    expect(parseCsv('a,b\n,')).toEqual([
      ['a', 'b'],
      ['', ''],
    ]);
  });

  it('sniffs ; and TAB from the header line and honours an explicit delimiter', () => {
    expect(sniffDelimiter('a;b;c\n1,2,3')).toBe(';');
    expect(sniffDelimiter('a\tb\tc')).toBe('\t');
    expect(sniffDelimiter('"a;b",c,d')).toBe(',');
    expect(sniffDelimiter('single')).toBe(',');
    expect(parseCsv('a;b\n1;2')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(parseCsv('a\tb\n1\t2')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(parseCsv('a;b,c\n1;2,3', ',')).toEqual([
      ['a;b', 'c'],
      ['1;2', '3'],
    ]);
  });

  it('returns no rows for empty input', () => {
    expect(parseCsv('')).toEqual([]);
    expect(parseCsv('\n\n')).toEqual([]);
  });
});

describe('stringifyCsv', () => {
  it('quotes only where needed and ends rows with CRLF', () => {
    expect(
      stringifyCsv([
        ['a', 'b,c', 'd"e', 'f\ng'],
        ['', 'x', 'y', 'z'],
      ]),
    ).toBe('a,"b,c","d""e","f\ng"\r\n,x,y,z\r\n');
  });

  it('round-trips through parseCsv', () => {
    const rows = [
      ['t', 'd'],
      ['a;b', 'multi\nline "q"'],
      ['', ','],
      ['\ttab', 'x'],
    ];
    for (const d of [',', ';', '\t'] as const) expect(parseCsv(stringifyCsv(rows, d), d)).toEqual(rows);
  });
});

describe('joinList / splitList', () => {
  it('round-trips items with ; and backslashes', () => {
    const items = ['a', 'b;c', 'd\\e', 'x\\;y', ';', '\\'];
    expect(splitList(joinList(items))).toEqual(items);
  });

  it('joins with "; " and escapes', () => {
    expect(joinList(['a', 'b;c', 'd\\'])).toBe('a; b\\;c; d\\\\');
    expect(joinList([])).toBe('');
  });

  it('splits foreign input leniently', () => {
    expect(splitList('')).toEqual([]);
    expect(splitList(' a ;b;; c ')).toEqual(['a', 'b', 'c']);
  });
});

describe('guardCell / unguardCell', () => {
  it('prefixes cells that start with = + - @ TAB CR', () => {
    for (const c of ['=1+1', '+1', '-1', '@x', '\tx', '\rx']) {
      expect(guardCell(c)).toBe(`'${c}`);
      expect(unguardCell(guardCell(c))).toBe(c);
    }
  });

  it('leaves other cells alone and round-trips an apostrophe before a trigger', () => {
    for (const c of ['hello', "it's", '', "'plain", 'a=b']) {
      expect(guardCell(c)).toBe(c);
      expect(unguardCell(c)).toBe(c);
    }
    for (const c of ["'=x", "''-1"]) expect(unguardCell(guardCell(c))).toBe(c);
  });

  it('only strips the apostrophe before a trigger character', () => {
    expect(unguardCell("'abc")).toBe("'abc");
    expect(unguardCell("'=SUM(A1)")).toBe('=SUM(A1)');
  });
});
