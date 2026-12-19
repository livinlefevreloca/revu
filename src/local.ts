import { access } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { type Worktree, currentBranch, git } from './git.ts';

/**
 * Local git operations behind the dashboard's buttons: checking a pull request out
 * into a worktree, merging the default branch into a worktree's branch, and listing
 * refs to diff against. Nothing here pushes.
 */

export class LocalGitError extends Error {}

/** owner/name (lowercase) of a GitHub remote URL, or null for anything else. */
export function githubRepoOf(url: string): string | null {
  const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? m[1].toLowerCase() : null;
}

/** The main checkout among the worktrees whose origin is the given GitHub repo. */
export async function cloneFor(worktrees: Worktree[], repo: string): Promise<Worktree | null> {
  for (const wt of worktrees) {
    // A main checkout keeps its .git inside itself; linked worktrees point elsewhere.
    if (dirname(wt.commonDir) !== wt.path) continue;
    const url = await git(wt.path, ['remote', 'get-url', 'origin']).catch(() => '');
    if (githubRepoOf(url) === repo.toLowerCase()) return wt;
  }
  return null;
}

/** Path of the worktree that has a branch checked out, the main checkout included. */
export async function worktreeOnBranch(clone: Worktree, branch: string): Promise<string | null> {
  let path: string | null = null;
  for (const line of (await git(clone.path, ['worktree', 'list', '--porcelain'])).split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}`) return path;
  }
  return null;
}

/**
 * The .worktrees/ folder name for a branch: the leading personal prefix (adam/,
 * devin/) dropped and any other slash turned into a dash.
 */
export function folderFor(branch: string): string {
  const parts = branch.split('/');
  return (parts.length > 1 ? parts.slice(1) : parts).join('-').replace(/[^\w.-]/g, '-');
}

/** The local branch a PR checks out to: its own for same-repo PRs, pr-<n> for forks. */
export function localBranchFor(pr: { number: number; headRefName: string; crossRepository: boolean }): string {
  return pr.crossRepository ? `pr-${pr.number}` : pr.headRefName;
}

const exists = (p: string) => access(p).then(() => true, () => false);
const hasRef = (wt: Worktree, ref: string) => git(wt.path, ['rev-parse', '--verify', '--quiet', ref]).then(() => true, () => false);

/**
 * Check a PR's branch out into <clone>/.worktrees/<folder>, or find the worktree that
 * already has it. Same-repo PRs get a branch tracking origin, so pushes from it work;
 * an existing local branch is used as it is, never moved. Fork PRs get pr-<n> from
 * refs/pull/<n>/head.
 */
export async function checkoutPr(
  clone: Worktree,
  pr: { number: number; headRefName: string; crossRepository: boolean },
): Promise<{ path: string; branch: string; created: boolean }> {
  const branch = localBranchFor(pr);
  await git(clone.path, ['check-ref-format', '--branch', branch]).catch(() => {
    throw new LocalGitError(`not a valid branch name: ${branch}`);
  });
  const existing = await worktreeOnBranch(clone, branch);
  if (existing) return { path: existing, branch, created: false };

  if (pr.crossRepository) {
    await git(clone.path, ['fetch', 'origin', `+refs/pull/${pr.number}/head:refs/heads/${branch}`]);
  } else {
    await git(clone.path, ['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  }

  let path = join(clone.path, '.worktrees', folderFor(branch));
  for (let n = 2; await exists(path); n++) path = join(clone.path, '.worktrees', `${folderFor(branch)}-${n}`);

  if (pr.crossRepository || (await hasRef(clone, `refs/heads/${branch}`))) {
    await git(clone.path, ['worktree', 'add', path, branch]);
  } else {
    await git(clone.path, ['worktree', 'add', '--track', '-b', branch, path, `origin/${branch}`]);
  }
  return { path, branch, created: true };
}

/** origin's default branch (main or master), from origin/HEAD or whichever of the two exists. */
export async function defaultBranch(wt: Worktree): Promise<string> {
  const head = (await git(wt.path, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).catch(() => '')).trim();
  if (head) return head.replace(/^origin\//, '');
  for (const name of ['main', 'master']) if (await hasRef(wt, `refs/remotes/origin/${name}`)) return name;
  throw new LocalGitError('cannot tell the default branch: no origin/HEAD, origin/main or origin/master');
}

/**
 * Fetch origin's default branch and merge it into the worktree's branch. Refuses with
 * uncommitted changes. On conflicts the merge is aborted, so the worktree is left as it
 * was, and the conflicting files are named. The result is not pushed.
 */
export async function mergeDefault(wt: Worktree): Promise<{ base: string; merged: number; message: string }> {
  const branch = await currentBranch(wt);
  if (!branch) throw new LocalGitError('HEAD is detached; check out a branch first');
  const base = await defaultBranch(wt);
  if (branch === base) throw new LocalGitError(`this worktree is on ${base} itself`);
  if ((await git(wt.path, ['status', '--porcelain', '--untracked-files=no'])).trim()) {
    throw new LocalGitError('commit or stash the uncommitted changes first');
  }
  await git(wt.path, ['fetch', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`]);
  const behind = Number((await git(wt.path, ['rev-list', '--count', `HEAD..origin/${base}`])).trim());
  if (!behind) return { base, merged: 0, message: `${branch} already has everything in origin/${base}` };
  try {
    await git(wt.path, ['merge', '--no-edit', `origin/${base}`]);
  } catch (err) {
    const conflicts = (await git(wt.path, ['diff', '--name-only', '--diff-filter=U']).catch(() => '')).split('\n').filter(Boolean);
    await git(wt.path, ['merge', '--abort']).catch(() => {});
    if (conflicts.length) {
      throw new LocalGitError(`merging origin/${base} conflicts in ${conflicts.join(', ')}; merge aborted, resolve it in a terminal`);
    }
    throw new LocalGitError(`git merge failed: ${(err as { stderr?: string }).stderr?.trim() || (err as Error).message}`);
  }
  return { base, merged: behind, message: `Merged ${behind} commit${behind === 1 ? '' : 's'} from origin/${base} into ${branch} (not pushed)` };
}

/** Branches to diff against, newest commit first: origin's, then local ones. */
export async function listRefs(wt: Worktree, limit = 400): Promise<string[]> {
  const out = await git(wt.path, [
    'for-each-ref',
    '--sort=-committerdate',
    `--count=${limit}`,
    '--format=%(refname:short)',
    'refs/remotes/origin',
    'refs/heads',
  ]);
  return out.split('\n').filter((r) => r && r !== 'origin' && r !== 'origin/HEAD');
}

/** Throw unless a base names a commit; refuses option-like names before git sees them. */
export async function verifyBase(wt: Worktree, base: string): Promise<void> {
  if (!/^[\w][\w./@^~-]*$/.test(base) || (await git(wt.path, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]).then(() => false, () => true))) {
    throw new LocalGitError(`unknown base: ${base}`);
  }
}
