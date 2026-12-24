import { expect, it } from 'vitest';
import { Normaliser } from './normalise.js';
import { comparable } from './pg.js';

// Fixed ids instead of waiting for nanoid to roll a leading `-` (the CSV export guards such a cell with `'`).
it('drops the CSV formula guard together with an id that starts with `-`', () => {
  const n = new Normaliser();
  n.learn({ id: '-abcdefghij', parentId: '_abcdefghij' });
  const [plain, dash] = ['<id:2>', '<id:1>'];
  expect(n.apply("ref,parent\r\n'-abcdefghij,_abcdefghij\r\n")).toBe(`ref,parent\r\n${dash},${plain}\r\n`);
  expect(n.apply('\'-abcdefghij,"\'-abcdefghij;x"')).toBe(`${dash},"${dash};x"`);
  // A quoted id in a message is text, not a guard.
  expect(n.apply("task '-abcdefghij' not found")).toBe(`task '${dash}' not found`);
});

it('compares PostgreSQL answers without JSON key order and the health pool, but with array order', () => {
  const text = (s: string) => comparable({ text: s });
  expect(text('{"b":[1,2],"a":{"d":1,"c":<volatile>}}')).toEqual(text('{"a": {"c": <volatile>, "d": 1}, "b": [1, 2]}'));
  expect(text('{"b":[1,2]}')).not.toEqual(text('{"b":[2,1]}'));
  expect(text('[not json')).toEqual({ text: '[not json' });
  expect(comparable({ protocolVersion: 1, pool: {} })).toEqual({ protocolVersion: 1 });
  expect(comparable({ pool: 1 })).toEqual({ pool: 1 });
});
