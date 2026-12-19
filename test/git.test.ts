import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { diffWorktree, discoverWorktrees, parseUnifiedDiff, safeJoin } from '../src/git.ts';
import { makeRepo, run, write } from './helpers.ts';

test('parses hunks with line numbers on both sides', () => {
  const [file] = parseUnifiedDiff(
    [
      'diff --git a/x.py b/x.py',
      'index 1..2 100644',
      '--- a/x.py',
      '+++ b/x.py',
      '@@ -1,3 +1,3 @@',
      ' a',
      '-b',
      '+B',
      ' c',
      '',
    ].join('\n'),
  );
  assert.equal(file.path, 'x.py');
  assert.deepEqual(
    file.hunks[0].lines.map((l) => [l.kind, l.oldLine, l.newLine]),
    [
      ['context', 1, 1],
      ['del', 2, null],
      ['add', null, 2],
      ['context', 3, 3],
    ],
  );
});

test('unstaged mode hides staged changes; head mode shows them; untracked files show in both', async () => {
  const wt = await makeRepo({ 'a.txt': '1\n2\n', 'b.txt': 'x\n' });
  write(wt, 'a.txt', '1\n2\n3\n');
  write(wt, 'b.txt', 'y\n');
  run(wt.path, 'add', 'b.txt');
  write(wt, 'new.txt', 'hello\n');

  const unstaged = await diffWorktree(wt, 'unstaged');
  assert.deepEqual(unstaged.map((f) => [f.path, f.status]), [['a.txt', 'modified'], ['new.txt', 'untracked']]);
  assert.equal(unstaged[1].hunks[0].lines[0].text, 'hello');

  const head = await diffWorktree(wt, 'head');
  assert.deepEqual(head.map((f) => f.path), ['a.txt', 'b.txt', 'new.txt']);
});

test('discovers repos under a root and their linked worktrees', async () => {
  const wt = await makeRepo();
  const linked = join(wt.path, '..', `${wt.name}-wt`);
  run(wt.path, 'worktree', 'add', '-q', linked, '-b', 'feature');
  const found = await discoverWorktrees([wt.path]);
  assert.equal(found.length, 2);
  assert.equal(new Set(found.map((f) => f.commonDir)).size, 1);
  assert.notEqual(found[0].id, found[1].id);
});

test('leaves out worktrees whose folder was deleted', async () => {
  const wt = await makeRepo();
  for (const name of ['kept', 'gone']) run(wt.path, 'worktree', 'add', '-q', join(wt.path, '.worktrees', name), '-b', name);
  rmSync(join(wt.path, '.worktrees', 'gone'), { recursive: true });
  assert.deepEqual((await discoverWorktrees([wt.path])).map((w) => w.name), [wt.name, 'kept']);
});

test('refuses paths that escape the worktree', () => {
  assert.throws(() => safeJoin('/repo', '../etc/passwd'), /escapes/);
  assert.equal(safeJoin('/repo', 'src/a.py'), '/repo/src/a.py');
});
