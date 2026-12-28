import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseParityArgs } from './parity-args.mjs';

// vitest's `-u, --update [type]` takes an optional value: a bare flag swallows the file filter after it and the
// whole suite records.
test('--record cannot take the next argument, on either side of the filter', () => {
  for (const args of [
    ['--record', 'rest-b-misc'],
    ['rest-b-misc', '--record'],
  ]) {
    const { rest } = parseParityArgs(args);
    assert.ok(rest.includes('rest-b-misc'));
    assert.deepEqual(
      rest.filter((a) => a !== 'rest-b-misc'),
      ['--update=all'],
    );
  }
});

test('--target and --load are taken out, the rest keeps its order', () => {
  assert.deepEqual(parseParityArgs(['--target', 'awm', '--load', '--tasks', '5']), {
    target: 'awm',
    load: true,
    record: false,
    rest: ['--tasks', '5'],
  });
});

test('record is told apart so the runner can rewrite golden files', () => {
  for (const flag of ['--record', '-u', '--update=all']) assert.equal(parseParityArgs([flag]).record, true, flag);
});
