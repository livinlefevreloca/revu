import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type Worktree, worktreeFor } from '../src/git.ts';

/** A throwaway repo with one committed file. */
export async function makeRepo(files: Record<string, string> = { 'app.py': 'a\nb\nc\nd\ne\nf\ng\n' }): Promise<Worktree> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'revu-test-')));
  run(dir, 'init', '-q', '-b', 'main');
  run(dir, 'config', 'user.email', 't@example.com');
  run(dir, 'config', 'user.name', 'Test');
  for (const [path, content] of Object.entries(files)) writeFileSync(join(dir, path), content);
  run(dir, 'add', '.');
  run(dir, 'commit', '-qm', 'init');
  return (await worktreeFor(dir))!;
}

export function run(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
}

export function write(wt: Worktree, path: string, content: string): void {
  writeFileSync(join(wt.path, path), content);
}
