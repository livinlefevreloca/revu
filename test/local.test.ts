import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { type Worktree, diffWorktree, worktreeFor } from '../src/git.ts';
import { checkoutPr, cloneFor, defaultBranch, folderFor, githubRepoOf, listRefs, mergeDefault, verifyBase } from '../src/local.ts';
import { makeRepo, run, write } from './helpers.ts';

/**
 * An "origin" with main, a feature branch and a fork PR ref, and a clone of it whose
 * origin/HEAD points at main, like a fresh `git clone`.
 */
async function originAndClone(): Promise<{ origin: Worktree; clone: Worktree }> {
  const origin = await makeRepo({ 'app.py': 'one\ntwo\nthree\n' });
  run(origin.path, 'checkout', '-qb', 'adam/feature');
  write(origin, 'feature.py', 'new\n');
  run(origin.path, 'add', '.');
  run(origin.path, 'commit', '-qm', 'feature');
  run(origin.path, 'checkout', '-qb', 'fork-work', 'main');
  write(origin, 'fork.py', 'from a fork\n');
  run(origin.path, 'add', '.');
  run(origin.path, 'commit', '-qm', 'fork');
  run(origin.path, 'update-ref', 'refs/pull/5/head', 'fork-work');
  run(origin.path, 'checkout', '-q', 'main');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'revu-clone-')));
  execFileSync('git', ['clone', '-q', origin.path, dir]);
  run(dir, 'config', 'user.email', 't@example.com');
  run(dir, 'config', 'user.name', 'Test');
  return { origin, clone: (await worktreeFor(dir))! };
}

test('githubRepoOf reads SSH and HTTPS remotes; folderFor drops the personal prefix', () => {
  assert.equal(githubRepoOf('git@github.com:meetalbert/Albert-Main.git'), 'meetalbert/albert-main');
  assert.equal(githubRepoOf('https://github.com/meetalbert/albert-main\n'), 'meetalbert/albert-main');
  assert.equal(githubRepoOf('/some/local/path'), null);
  assert.equal(folderFor('adam/pde-limit-index'), 'pde-limit-index');
  assert.equal(folderFor('adam/team/x'), 'team-x');
  assert.equal(folderFor('main'), 'main');
});

test('cloneFor finds the main checkout by its GitHub origin and skips linked worktrees', async () => {
  const main = await makeRepo();
  run(main.path, 'remote', 'add', 'origin', 'git@github.com:acme/app.git');
  run(main.path, 'worktree', 'add', '-q', '-b', 'side', join(main.path, '.worktrees', 'side'));
  const linked = (await worktreeFor(join(main.path, '.worktrees', 'side')))!;
  assert.equal((await cloneFor([linked, main], 'Acme/App'))?.path, main.path);
  assert.equal(await cloneFor([linked, main], 'acme/other'), null);
});

test('checkoutPr makes a tracking worktree in .worktrees/, and finds it the second time', async () => {
  const { clone } = await originAndClone();
  const pr = { number: 7, headRefName: 'adam/feature', crossRepository: false };
  const first = await checkoutPr(clone, pr);
  assert.equal(first.path, join(clone.path, '.worktrees', 'feature'));
  assert.equal(first.created, true);
  assert.ok(existsSync(join(first.path, 'feature.py')));
  assert.equal(run(first.path, 'rev-parse', '--abbrev-ref', '@{upstream}').trim(), 'origin/adam/feature');
  const again = await checkoutPr(clone, pr);
  assert.deepEqual(again, { path: first.path, branch: 'adam/feature', created: false });
});

test('checkoutPr takes a fork PR from refs/pull/<n>/head into pr-<n>', async () => {
  const { clone } = await originAndClone();
  const r = await checkoutPr(clone, { number: 5, headRefName: 'fork-work', crossRepository: true });
  assert.equal(r.branch, 'pr-5');
  assert.equal(r.path, join(clone.path, '.worktrees', 'pr-5'));
  assert.ok(existsSync(join(r.path, 'fork.py')));
});

test('mergeDefault merges new commits from origin, refuses dirty trees, aborts on conflicts', async () => {
  const { origin, clone } = await originAndClone();
  const { path } = await checkoutPr(clone, { number: 7, headRefName: 'adam/feature', crossRepository: false });
  const wt = (await worktreeFor(path))!;
  assert.equal(await defaultBranch(wt), 'main');
  assert.match((await mergeDefault(wt)).message, /already has everything in origin\/main/);

  write(origin, 'later.py', 'later\n');
  run(origin.path, 'add', '.');
  run(origin.path, 'commit', '-qm', 'later on main');
  write(wt, 'app.py', 'dirty\n');
  await assert.rejects(mergeDefault(wt), /commit or stash/);
  run(wt.path, 'checkout', '--', 'app.py');
  const merged = await mergeDefault(wt);
  assert.equal(merged.merged, 1);
  assert.ok(existsSync(join(wt.path, 'later.py')));

  // Both sides change the same line.
  write(origin, 'app.py', 'origin\n');
  run(origin.path, 'commit', '-qam', 'origin edit');
  write(wt, 'app.py', 'branch\n');
  run(wt.path, 'commit', '-qam', 'branch edit');
  const head = run(wt.path, 'rev-parse', 'HEAD');
  await assert.rejects(mergeDefault(wt), /conflicts in app\.py; merge aborted/);
  assert.equal(run(wt.path, 'rev-parse', 'HEAD'), head, 'the branch is left where it was');
  assert.equal(run(wt.path, 'status', '--porcelain'), '', 'and the tree is clean');
});

test('base mode diffs from the merge base, so commits on the base do not show', async () => {
  const { origin, clone } = await originAndClone();
  const { path } = await checkoutPr(clone, { number: 7, headRefName: 'adam/feature', crossRepository: false });
  const wt = (await worktreeFor(path))!;
  // main moves on after the branch left it; that change is not the branch's.
  write(origin, 'main-only.py', 'x\n');
  run(origin.path, 'add', '.');
  run(origin.path, 'commit', '-qm', 'main moves');
  run(wt.path, 'fetch', '-q', 'origin');
  write(wt, 'wip.py', 'uncommitted\n');
  const files = await diffWorktree(wt, 'base', 'origin/main');
  assert.deepEqual(files.map((f) => [f.path, f.status]), [['feature.py', 'added'], ['wip.py', 'untracked']]);

  const refs = await listRefs(wt);
  assert.ok(refs.includes('origin/main') && refs.includes('origin/adam/feature') && !refs.includes('origin/HEAD'));
  await verifyBase(wt, 'origin/main');
  await assert.rejects(verifyBase(wt, '--output=/tmp/x'), /unknown base/);
  await assert.rejects(verifyBase(wt, 'origin/nope'), /unknown base/);
});
