import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** A git working tree: the main checkout or a linked worktree. */
export interface Worktree {
  /** Stable id used in URLs and store paths: basename plus a hash of the absolute path. */
  id: string;
  path: string;
  /** The shared .git directory, where the review store lives. */
  commonDir: string;
  name: string;
}

/** unstaged: index to working tree. head: HEAD to working tree. base: the merge base with a chosen ref to working tree. */
export type DiffMode = 'unstaged' | 'head' | 'base';

export interface DiffLine {
  kind: 'context' | 'add' | 'del';
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface Hunk {
  header: string;
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  oldPath: string | null;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';
  binary: boolean;
  hunks: Hunk[];
}

// Untracked files above this size are listed but not rendered; they are almost
// always generated artifacts nobody wants to review line by line.
const MAX_UNTRACKED_BYTES = 1024 * 1024;

/** Run git in a directory and return stdout. */
export async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

/** Resolve the worktree containing a directory, or null when it is not inside a git repo. */
export async function worktreeFor(dir: string): Promise<Worktree | null> {
  try {
    const out = await git(dir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
    const [top, commonDir] = out.trim().split('\n');
    return makeWorktree(top, commonDir);
  } catch {
    return null;
  }
}

/** Find every worktree under the given roots, including linked worktrees of repos found there. */
export async function discoverWorktrees(roots: string[], maxDepth = 3): Promise<Worktree[]> {
  const found = new Map<string, Worktree>();
  for (const root of roots) {
    for (const dir of await findRepoDirs(resolve(root), maxDepth)) {
      const wt = await worktreeFor(dir);
      if (!wt) continue;
      found.set(wt.path, wt);
      for (const linked of await linkedWorktrees(wt)) found.set(linked.path, linked);
    }
  }
  return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** Current HEAD commit, or null in a repo with no commits yet. */
export async function headSha(wt: Worktree): Promise<string | null> {
  try {
    return (await git(wt.path, ['rev-parse', 'HEAD'])).trim();
  } catch {
    return null;
  }
}

export async function currentBranch(wt: Worktree): Promise<string | null> {
  try {
    const out = (await git(wt.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    return out === 'HEAD' ? null : out;
  } catch {
    return null;
  }
}

/** Contents of a file in the working tree, or null when it does not exist. */
export async function readWorkingFile(wt: Worktree, path: string): Promise<string | null> {
  try {
    return await readFile(safeJoin(wt.path, path), 'utf8');
  } catch {
    return null;
  }
}

/** Contents of a file at HEAD, or null when it is not tracked there. */
export async function readHeadFile(wt: Worktree, path: string): Promise<string | null> {
  try {
    return await git(wt.path, ['show', `HEAD:${path}`]);
  } catch {
    return null;
  }
}

/**
 * Changes in a worktree. "unstaged" compares the index to the working tree; "head"
 * compares HEAD to the working tree, so staged changes show too; "base" compares the
 * merge base of HEAD and `base` to the working tree, like a PR against that base plus
 * uncommitted work. Untracked files are included in every mode as all-added files.
 */
export async function diffWorktree(wt: Worktree, mode: DiffMode = 'unstaged', base?: string): Promise<FileDiff[]> {
  const args = ['diff', '--no-color', '--no-ext-diff', '-U3', '-M'];
  if (mode === 'head' && (await headSha(wt))) args.push('HEAD');
  if (mode === 'base') {
    if (!base) throw new Error('base mode needs a base ref');
    args.push('--merge-base', base, '--');
  }
  const files = parseUnifiedDiff(await git(wt.path, args));
  const untracked = (await git(wt.path, ['ls-files', '--others', '--exclude-standard', '-z']))
    .split('\0')
    .filter(Boolean);
  for (const path of untracked) files.push(await untrackedDiff(wt, path));
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/** Parse `git diff` output into files and hunks. */
export function parseUnifiedDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  let file: FileDiff | null = null;
  let hunk: Hunk | null = null;
  let oldNo = 0;
  let newNo = 0;

  for (const raw of text.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(raw);
      file = { path: m ? m[2] : raw, oldPath: null, status: 'modified', binary: false, hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;

    if (!hunk) {
      if (raw.startsWith('new file mode')) file.status = 'added';
      else if (raw.startsWith('deleted file mode')) file.status = 'deleted';
      else if (raw.startsWith('rename from ')) {
        file.status = 'renamed';
        file.oldPath = raw.slice('rename from '.length);
      } else if (raw.startsWith('rename to ')) file.path = raw.slice('rename to '.length);
      else if (raw.startsWith('Binary files ')) file.binary = true;
      else if (raw.startsWith('+++ ') && raw !== '+++ /dev/null') file.path = stripPrefix(raw.slice(4));
    }

    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (header) {
      oldNo = Number(header[1]);
      newNo = Number(header[2]);
      hunk = { header: raw, oldStart: oldNo, newStart: newNo, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;

    const marker = raw[0];
    const body = raw.slice(1);
    if (marker === ' ') hunk.lines.push({ kind: 'context', text: body, oldLine: oldNo++, newLine: newNo++ });
    else if (marker === '+') hunk.lines.push({ kind: 'add', text: body, oldLine: null, newLine: newNo++ });
    else if (marker === '-') hunk.lines.push({ kind: 'del', text: body, oldLine: oldNo++, newLine: null });
    // "\ No newline at end of file" and the trailing empty split element carry no line.
  }
  return files;
}

/** Throw unless a repo-relative path stays inside the worktree. */
export function safeJoin(root: string, rel: string): string {
  const full = resolve(root, rel);
  if (full !== root && !full.startsWith(root + '/')) throw new Error(`path escapes worktree: ${rel}`);
  return full;
}

async function untrackedDiff(wt: Worktree, path: string): Promise<FileDiff> {
  const file: FileDiff = { path, oldPath: null, status: 'untracked', binary: false, hunks: [] };
  const full = safeJoin(wt.path, path);
  const info = await stat(full).catch(() => null);
  if (!info?.isFile() || info.size > MAX_UNTRACKED_BYTES) {
    file.binary = true;
    return file;
  }
  const buf = await readFile(full);
  if (buf.subarray(0, 8000).includes(0)) {
    file.binary = true;
    return file;
  }
  const lines = splitLines(buf.toString('utf8'));
  if (lines.length === 0) return file;
  file.hunks.push({
    header: `@@ -0,0 +1,${lines.length} @@`,
    oldStart: 0,
    newStart: 1,
    lines: lines.map((text, i) => ({ kind: 'add', text, oldLine: null, newLine: i + 1 })),
  });
  return file;
}

/** Split file contents into lines without the phantom empty line after a trailing newline. */
export function splitLines(content: string): string[] {
  if (content === '') return [];
  const lines = content.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function makeWorktree(path: string, commonDir: string): Worktree {
  const hash = createHash('sha1').update(path).digest('hex').slice(0, 6);
  const name = basename(path);
  return { id: `${name.replace(/[^\w.-]/g, '_')}-${hash}`, path, commonDir, name };
}

async function linkedWorktrees(wt: Worktree): Promise<Worktree[]> {
  try {
    const out = await git(wt.path, ['worktree', 'list', '--porcelain']);
    // One blank-line separated block per worktree. Git keeps listing ones whose folder was
    // deleted, marked prunable.
    return out
      .split('\n\n')
      .filter((block) => block.startsWith('worktree ') && !/^prunable\b/m.test(block))
      .map((block) => block.split('\n')[0].slice('worktree '.length))
      .filter((p) => p !== wt.path)
      .map((p) => makeWorktree(p, wt.commonDir));
  } catch {
    return [];
  }
}

async function findRepoDirs(dir: string, depth: number): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  if (entries.some((e) => e.name === '.git')) return [dir];
  if (depth === 0) return [];
  const nested = await Promise.all(
    entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
      .map((e) => findRepoDirs(join(dir, e.name), depth - 1)),
  );
  return nested.flat();
}

function stripPrefix(p: string): string {
  return p.startsWith('b/') || p.startsWith('a/') ? p.slice(2) : p;
}
