import assert from 'node:assert/strict';
import { test } from 'node:test';

import { captureAnchor, relocate } from '../src/anchor.ts';

const file = ['import os', 'def run(x):', '    total = x + 1', '    return total', '', 'run(2)'];

test('stays put when nothing changed', () => {
  const a = captureAnchor(file, 3, 'new');
  assert.deepEqual(relocate(a, file), { line: 3, outdated: false });
});

test('follows the line when code is inserted above it', () => {
  const a = captureAnchor(file, 3, 'new');
  const edited = ['import os', 'import sys', '', ...file.slice(1)];
  assert.deepEqual(relocate(a, edited), { line: 5, outdated: false });
});

test('marks outdated in place when the line itself was edited', () => {
  const a = captureAnchor(file, 3, 'new');
  const edited = [...file];
  edited[2] = '    total = x + 2';
  assert.deepEqual(relocate(a, edited), { line: 3, outdated: true });
});

test('loses the line when its whole neighbourhood is gone', () => {
  const a = captureAnchor(file, 3, 'new');
  assert.deepEqual(relocate(a, ['something', 'else entirely']), { line: null, outdated: true });
});

test('a short line does not jump to an unrelated match', () => {
  const a = captureAnchor(['x = 1', '}', 'y = 2'], 2, 'new');
  assert.deepEqual(relocate(a, ['q', 'r', '}', 's']), { line: null, outdated: true });
});

test('a missing file is outdated with no line', () => {
  assert.deepEqual(relocate(captureAnchor(file, 1, 'new'), null), { line: null, outdated: true });
});

test('rejects lines outside the file', () => {
  assert.throws(() => captureAnchor(file, 7, 'new'), /out of range/);
  assert.throws(() => captureAnchor(file, 0, 'new'), /out of range/);
});
