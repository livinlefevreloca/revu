import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { type Worktree, currentBranch, git, safeJoin } from './git.ts';
import { LocalGitError } from './local.ts';

/**
 * Merge conflicts in a worktree: which operation stopped, which files are unmerged,
 * and each file split into plain text and conflict blocks for the resolver.
 */

export type Segment =
  | { kind: 'text'; lines: string[] }
  | {
      kind: 'conflict';
      ours: string[];
      /** Present with diff3/zdiff3 markers: the common ancestor's lines. */
      base: string[] | null;
      theirs: string[];
      oursLabel: string;
      theirsLabel: string;
      /** The block exactly as it stands, markers included, so an unresolved one can be written back. */
      raw: string[];
    };

export interface ConflictFile {
  path: string;
  /** git's two-letter unmerged status: UU both modified, AA both added, UD/DU deleted on one side, and so on. */
  status: string;
  /** Conflict blocks left; 0 once someone (or Claude) removed every marker. */
  conflicts: number;
  segments: Segment[];
  trailingNewline: boolean;
  /** Set when the resolver cannot handle the file: binary, or deleted on one side. */
  note: string | null;
}

export type Operation = 'merge' | 'rebase' | 'cherry-pick' | 'revert';

export interface ConflictState {
  operation: Operation | null;
  branch: string | null;
  /** What is being merged in, e.g. origin/master; null when git does not say. */
  theirs: string | null;
  files: ConflictFile[];
}

const OURS = /^<{7}(?: (.*))?$/;
const BASE = /^\|{7}(?: (.*))?$/;
const SPLIT = /^={7}$/;
const THEIRS = /^>{7}(?: (.*))?$/;

/** Split file contents into text and conflict blocks. Malformed markers stay text. */
export function parseConflicts(content: string): { segments: Segment[]; trailingNewline: boolean } {
  const lines = content.split('\n');
  const trailingNewline = lines.length > 1 && lines[lines.length - 1] === '';
  if (trailingNewline) lines.pop();
  const segments: Segment[] = [];
  let text: string[] = [];
  const flushText = () => {
    if (text.length) segments.push({ kind: 'text', lines: text });
    text = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const open = OURS.exec(lines[i]);
    if (!open) {
      text.push(lines[i]);
      continue;
    }
    // Read ahead for a complete block; give up (keep it as text) at a second opening marker or EOF.
    const ours: string[] = [];
    let base: string[] | null = null;
    const theirs: string[] = [];
    let part: 'ours' | 'base' | 'theirs' = 'ours';
    let end = -1;
    let theirsLabel = '';
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (OURS.test(l)) break;
      if (part === 'ours' && BASE.test(l)) {
        part = 'base';
        base = [];
      } else if (part !== 'theirs' && SPLIT.test(l)) part = 'theirs';
      else if (part === 'theirs' && THEIRS.test(l)) {
        end = j;
        theirsLabel = THEIRS.exec(l)![1] ?? '';
        break;
      } else (part === 'ours' ? ours : part === 'base' ? base! : theirs).push(l);
    }
    if (end < 0) {
      text.push(lines[i]);
      continue;
    }
    flushText();
    segments.push({ kind: 'conflict', ours, base, theirs, oursLabel: open[1] ?? '', theirsLabel, raw: lines.slice(i, end + 1) });
    i = end;
  }
  flushText();
  return { segments, trailingNewline };
}

export const countConflicts = (segments: Segment[]) => segments.filter((s) => s.kind === 'conflict').length;

async function gitDir(wt: Worktree): Promise<string> {
  return (await git(wt.path, ['rev-parse', '--absolute-git-dir'])).trim();
}

const readText = (p: string) => readFile(p, 'utf8').then((s) => s.trim(), () => null);

/** The operation stopped in this worktree, and the name of what it brings in. */
async function operationOf(wt: Worktree): Promise<{ operation: Operation | null; theirs: string | null }> {
  const dir = await gitDir(wt);
  const exists = async (name: string) => (await readText(join(dir, name))) !== null;
  if (await exists('MERGE_HEAD')) {
    // MERGE_MSG starts "Merge branch 'x'" or "Merge remote-tracking branch 'origin/x'".
    const msg = (await readText(join(dir, 'MERGE_MSG'))) ?? '';
    return { operation: 'merge', theirs: /branch '([^']+)'/.exec(msg)?.[1] ?? null };
  }
  if ((await exists('rebase-merge/head-name')) || (await exists('rebase-apply/head-name'))) {
    const onto = (await readText(join(dir, 'rebase-merge/onto'))) ?? (await readText(join(dir, 'rebase-apply/onto')));
    return { operation: 'rebase', theirs: onto ? onto.slice(0, 12) : null };
  }
  if (await exists('CHERRY_PICK_HEAD')) return { operation: 'cherry-pick', theirs: ((await readText(join(dir, 'CHERRY_PICK_HEAD'))) ?? '').slice(0, 12) || null };
  if (await exists('REVERT_HEAD')) return { operation: 'revert', theirs: ((await readText(join(dir, 'REVERT_HEAD'))) ?? '').slice(0, 12) || null };
  return { operation: null, theirs: null };
}

/** Unmerged paths and their two-letter status, from `git status`. */
async function unmerged(wt: Worktree): Promise<Map<string, string>> {
  const out = await git(wt.path, ['status', '--porcelain=v1', '-z', '--untracked-files=no']);
  const found = new Map<string, string>();
  for (const entry of out.split('\0')) {
    const xy = entry.slice(0, 2);
    if (['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(xy)) found.set(entry.slice(3), xy);
  }
  return found;
}

const DELETED_NOTE: Record<string, string> = {
  UD: 'Deleted on their side, changed on ours',
  DU: 'Deleted on our side, changed on theirs',
  DD: 'Deleted on both sides',
  AU: 'Added on our side only',
  UA: 'Added on their side only',
};

export async function conflictState(wt: Worktree): Promise<ConflictState> {
  const [{ operation, theirs }, branch, paths] = await Promise.all([operationOf(wt), currentBranch(wt), unmerged(wt)]);
  const files: ConflictFile[] = [];
  for (const [path, status] of [...paths].sort(([a], [b]) => a.localeCompare(b))) {
    const content = await readFile(safeJoin(wt.path, path), 'utf8').catch(() => null);
    let note = DELETED_NOTE[status] ? `${DELETED_NOTE[status]}: resolve it in a terminal (git rm or git add)` : null;
    if (content === null) note ??= 'Missing from the working tree: resolve it in a terminal';
    else if (content.includes('\0')) note = 'Binary file: resolve it in a terminal';
    const parsed = content !== null && !note ? parseConflicts(content) : { segments: [], trailingNewline: true };
    files.push({ path, status, conflicts: countConflicts(parsed.segments), segments: parsed.segments, trailingNewline: parsed.trailingNewline, note });
  }
  return { operation, branch, theirs, files };
}

async function requireUnmerged(wt: Worktree, path: string): Promise<void> {
  if (!(await unmerged(wt)).has(path)) throw new LocalGitError(`${path} is not an unmerged file`);
}

/** Write the resolver's version of an unmerged file. Remaining markers are allowed: saving is not resolving. */
export async function saveConflictFile(wt: Worktree, path: string, content: string): Promise<void> {
  await requireUnmerged(wt, path);
  await writeFile(safeJoin(wt.path, path), content);
}

/** Stage an unmerged file as resolved, once no conflict markers are left in it. */
export async function markResolved(wt: Worktree, path: string): Promise<void> {
  await requireUnmerged(wt, path);
  const content = await readFile(safeJoin(wt.path, path), 'utf8');
  const left = countConflicts(parseConflicts(content).segments);
  if (left) throw new LocalGitError(`${path} still has ${left} conflict${left === 1 ? '' : 's'}`);
  await git(wt.path, ['add', '--', path]);
}

/** Finish the stopped operation once nothing is unmerged. Never pushes. */
export async function finishOperation(wt: Worktree): Promise<string> {
  const { operation } = await operationOf(wt);
  if (!operation) throw new LocalGitError('no merge, rebase, cherry-pick or revert is in progress');
  const left = await unmerged(wt);
  if (left.size) throw new LocalGitError(`${left.size} file${left.size === 1 ? ' is' : 's are'} still unmerged`);
  // GIT_EDITOR=true accepts the prepared message, which rebase --continue would otherwise open.
  const env = { ...process.env, GIT_EDITOR: 'true' };
  const args = operation === 'merge' ? ['commit', '--no-edit'] : [operation, '--continue'];
  await gitEnv(wt.path, args, env);
  return operation === 'merge' ? 'Committed the merge (not pushed)' : `Continued the ${operation}`;
}

/** Abort the stopped operation, putting the worktree back where it was before it. */
export async function abortOperation(wt: Worktree): Promise<string> {
  const { operation } = await operationOf(wt);
  if (!operation) throw new LocalGitError('no merge, rebase, cherry-pick or revert is in progress');
  await git(wt.path, [operation, '--abort']);
  return `Aborted the ${operation}`;
}

async function gitEnv(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const { execFile } = await import('node:child_process');
  await new Promise<void>((resolve, reject) =>
    execFile('git', args, { cwd, env }, (err, _out, stderr) => (err ? reject(new LocalGitError(stderr.trim() || err.message)) : resolve())),
  );
}

/**
 * Merge a branch from origin into the worktree and leave any conflicts in place for the
 * resolver, with zdiff3 markers so the common ancestor shows. Refuses with uncommitted
 * changes; returns the conflicted paths (empty when it merged cleanly).
 */
export async function mergeLeavingConflicts(wt: Worktree, branch: string): Promise<{ conflicts: string[]; message: string }> {
  if ((await operationOf(wt)).operation) {
    return { conflicts: [...(await unmerged(wt)).keys()], message: 'A merge is already in progress here' };
  }
  if ((await git(wt.path, ['status', '--porcelain', '--untracked-files=no'])).trim()) {
    throw new LocalGitError('commit or stash the uncommitted changes in the worktree first');
  }
  await git(wt.path, ['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  try {
    await git(wt.path, ['-c', 'merge.conflictStyle=zdiff3', 'merge', '--no-edit', `origin/${branch}`]);
    return { conflicts: [], message: `origin/${branch} merged cleanly (not pushed); GitHub may not have caught up yet` };
  } catch (err) {
    const conflicts = [...(await unmerged(wt)).keys()];
    if (!conflicts.length) throw new LocalGitError(`git merge failed: ${(err as { stderr?: string }).stderr?.trim() || (err as Error).message}`);
    return { conflicts, message: `${conflicts.length} file${conflicts.length === 1 ? '' : 's'} conflict with origin/${branch}` };
  }
}
