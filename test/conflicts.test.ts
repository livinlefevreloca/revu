import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { resolvePrompt } from '../src/claude.ts';
import { abortOperation, conflictState, finishOperation, markResolved, mergeLeavingConflicts, parseConflicts, saveConflictFile } from '../src/conflicts.ts';
import { type Worktree, worktreeFor } from '../src/git.ts';
import { makeRepo, run, write } from './helpers.ts';

test('parseConflicts reads merge and zdiff3 blocks and keeps malformed markers as text', () => {
  const merge = parseConflicts('a\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> origin/main\nz\n');
  assert.equal(merge.trailingNewline, true);
  assert.deepEqual(merge.segments, [
    { kind: 'text', lines: ['a'] },
    { kind: 'conflict', ours: ['ours'], base: null, theirs: ['theirs'], oursLabel: 'HEAD', theirsLabel: 'origin/main', raw: ['<<<<<<< HEAD', 'ours', '=======', 'theirs', '>>>>>>> origin/main'] },
    { kind: 'text', lines: ['z'] },
  ]);
  const diff3 = parseConflicts('<<<<<<< ours\n1\n||||||| base\n0\n=======\n2\n3\n>>>>>>> theirs');
  assert.equal(diff3.trailingNewline, false);
  assert.deepEqual(diff3.segments[0], {
    kind: 'conflict', ours: ['1'], base: ['0'], theirs: ['2', '3'], oursLabel: 'ours', theirsLabel: 'theirs',
    raw: ['<<<<<<< ours', '1', '||||||| base', '0', '=======', '2', '3', '>>>>>>> theirs'],
  });
  // An opening marker with no end is ordinary text.
  assert.deepEqual(parseConflicts('<<<<<<< HEAD\nno end\n').segments, [{ kind: 'text', lines: ['<<<<<<< HEAD', 'no end'] }]);
});

/** A clone whose branch and origin/main both changed the same line, plus a file only main changed. */
async function conflicted(): Promise<{ origin: Worktree; wt: Worktree }> {
  const origin = await makeRepo({ 'app.py': 'top\nshared\nbottom\n', 'other.py': 'x\n' });
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'revu-clone-')));
  execFileSync('git', ['clone', '-q', origin.path, dir]);
  run(dir, 'config', 'user.email', 't@example.com');
  run(dir, 'config', 'user.name', 'Test');
  run(dir, 'checkout', '-qb', 'adam/feature');
  const wt = (await worktreeFor(dir))!;
  write(wt, 'app.py', 'top\nbranch\nbottom\n');
  run(dir, 'commit', '-qam', 'branch');
  write(origin, 'app.py', 'top\nmain\nbottom\n');
  write(origin, 'other.py', 'y\n');
  run(origin.path, 'commit', '-qam', 'main');
  return { origin, wt };
}

test('mergeLeavingConflicts leaves zdiff3 conflicts; conflictState reports them', async () => {
  const { wt } = await conflicted();
  const r = await mergeLeavingConflicts(wt, 'main');
  assert.deepEqual(r.conflicts, ['app.py']);
  const state = await conflictState(wt);
  assert.equal(state.operation, 'merge');
  assert.equal(state.branch, 'adam/feature');
  assert.equal(state.theirs, 'origin/main');
  assert.equal(state.files.length, 1);
  const [f] = state.files;
  assert.equal(f.status, 'UU');
  assert.equal(f.conflicts, 1);
  const block = f.segments.find((s) => s.kind === 'conflict')!;
  assert.ok(block.kind === 'conflict' && block.base?.[0] === 'shared', 'zdiff3 shows the base');
  assert.match((await mergeLeavingConflicts(wt, 'main')).message, /already in progress/);
});

test('save keeps markers until resolved; mark refuses markers; finish commits the merge', async () => {
  const { wt } = await conflicted();
  await mergeLeavingConflicts(wt, 'main');
  await assert.rejects(markResolved(wt, 'app.py'), /still has 1 conflict/);
  await assert.rejects(saveConflictFile(wt, 'other.py', 'z\n'), /not an unmerged file/);
  await assert.rejects(saveConflictFile(wt, '../escape', ''), /not an unmerged file/);
  await assert.rejects(finishOperation(wt), /1 file is still unmerged/);
  await saveConflictFile(wt, 'app.py', 'top\nbranch\nmain\nbottom\n');
  await markResolved(wt, 'app.py');
  assert.equal((await conflictState(wt)).files.length, 0);
  assert.match(await finishOperation(wt), /Committed the merge/);
  assert.equal(readFileSync(join(wt.path, 'app.py'), 'utf8'), 'top\nbranch\nmain\nbottom\n');
  assert.equal(run(wt.path, 'rev-parse', 'HEAD^@').trim().split('\n').length, 2, 'a merge commit has two parents');
  assert.equal((await conflictState(wt)).operation, null);
});

test('abort puts the branch back; a clean merge reports no conflicts', async () => {
  const { origin, wt } = await conflicted();
  const head = run(wt.path, 'rev-parse', 'HEAD');
  await mergeLeavingConflicts(wt, 'main');
  assert.match(await abortOperation(wt), /Aborted the merge/);
  assert.equal(run(wt.path, 'rev-parse', 'HEAD'), head);
  await assert.rejects(abortOperation(wt), /no merge/);

  write(wt, 'app.py', 'top\nmain\nbottom\n');
  run(wt.path, 'commit', '-qam', 'match main');
  write(origin, 'new.py', 'n\n');
  run(origin.path, 'add', '.');
  run(origin.path, 'commit', '-qm', 'more');
  const clean = await mergeLeavingConflicts(wt, 'main');
  assert.deepEqual(clean.conflicts, []);
  assert.match(clean.message, /merged cleanly/);
});

test('the Claude prompt names the files and forbids running commands', () => {
  const p = resolvePrompt(['a.py', 'b/c.ts'], 'merge', 'origin/master');
  assert.match(p, /merge of origin\/master/);
  assert.match(p, /- a\.py\n- b\/c\.ts/);
  assert.match(p, /Do not run git or any other command/);
});
