import { expect, it } from 'vitest';
import { Normaliser } from './normalise.js';

// Fixed ids instead of waiting for nanoid to roll a leading `-` (the CSV export guards such a cell with `'`).
it('drops the CSV formula guard together with an id that starts with `-`', () => {
  const n = new Normaliser();
  n.learn({ id: '-abcdefghij', parentId: '_abcdefghij' });
  const [plain, dash] = ['<id:2>', '<id:1>'];
  expect(n.apply("ref,parent\r\n'-abcdefghij,_abcdefghij\r\n")).toBe(`ref,parent\r\n${dash},${plain}\r\n`);
  expect(n.apply("'-abcdefghij,\"'-abcdefghij;x\"")).toBe(`${dash},"${dash};x"`);
  // A quoted id in a message is text, not a guard.
  expect(n.apply("task '-abcdefghij' not found")).toBe(`task '${dash}' not found`);
});
