import { type ChildProcess, spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import type { Worktree } from './git.ts';

/**
 * Runs Claude Code headless (`claude -p`) to resolve merge conflicts. Claude may read
 * and search the worktree and edit only the conflicted files; Bash and everything else
 * is denied, so it cannot stage, commit or push. One job per worktree at a time.
 */

export interface ClaudeJob {
  state: 'running' | 'done' | 'failed';
  files: string[];
  startedAt: string;
  finishedAt: string | null;
  /** Claude's closing summary, or the error. */
  output: string;
}

// A conflict-heavy merge can take a while; past this the job is killed.
const TIMEOUT_MS = 15 * 60_000;

// launchd starts revu with a short PATH; Claude Code usually lives in ~/.local/bin.
const EXTRA_PATH = [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];

export function findClaude(): string | null {
  for (const dir of [...(process.env.PATH ?? '').split(delimiter), ...EXTRA_PATH]) {
    const candidate = join(dir, 'claude');
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

export function resolvePrompt(files: string[], operation: string, theirs: string | null): string {
  return [
    `This git worktree is in the middle of a ${operation}${theirs ? ` of ${theirs}` : ''} that stopped on conflicts.`,
    'Resolve the conflict markers in these files:',
    ...files.map((f) => `- ${f}`),
    '',
    'For each conflict block (<<<<<<< ours, ||||||| base when present, ======= then theirs >>>>>>>):',
    "work out what each side meant to change relative to the base, and write a version that keeps both sides' intent.",
    'Read surrounding code and other files when you need context. Remove every marker.',
    'Edit only the listed files. Do not run git or any other command.',
    'Finish with a short summary per file of how you resolved each conflict, flagging any you are unsure of.',
  ].join('\n');
}

export class ClaudeJobs {
  private jobs = new Map<string, ClaudeJob>();
  private procs = new Map<string, ChildProcess>();

  get(wt: Worktree): ClaudeJob | null {
    return this.jobs.get(wt.id) ?? null;
  }

  /** Start resolving; `onDone` runs when the job finishes either way. */
  start(wt: Worktree, files: string[], prompt: string, onDone: (job: ClaudeJob) => void): ClaudeJob {
    if (this.jobs.get(wt.id)?.state === 'running') throw new Error('Claude is already resolving conflicts in this worktree');
    const bin = findClaude();
    if (!bin) throw new Error('Claude Code (claude) was not found on PATH or in ~/.local/bin');
    const job: ClaudeJob = { state: 'running', files, startedAt: new Date().toISOString(), finishedAt: null, output: '' };
    this.jobs.set(wt.id, job);

    // Edit rules are relative to the working directory. The prompt goes on stdin, since
    // --allowedTools takes every argument after it.
    const args = [
      '-p',
      '--permission-mode',
      'default',
      '--disallowedTools',
      'Bash',
      'Write',
      'NotebookEdit',
      'WebFetch',
      'WebSearch',
      '--allowedTools',
      'Read',
      'Grep',
      'Glob',
      ...files.map((f) => `Edit(${f})`),
    ];
    const env = { ...process.env, PATH: [...EXTRA_PATH, process.env.PATH ?? ''].join(delimiter) };
    const child = spawn(bin, args, { cwd: wt.path, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.procs.set(wt.id, child);
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    const timer = setTimeout(() => child.kill('SIGTERM'), TIMEOUT_MS);
    const finish = (state: 'done' | 'failed', output: string) => {
      clearTimeout(timer);
      this.procs.delete(wt.id);
      Object.assign(job, { state, output, finishedAt: new Date().toISOString() });
      onDone(job);
    };
    child.on('error', (e) => finish('failed', e.message));
    child.on('close', (code, signal) => {
      if (code === 0) finish('done', out.trim());
      else finish('failed', signal ? `stopped (${signal})${signal === 'SIGTERM' ? ' after 15 minutes or on request' : ''}` : err.trim() || out.trim() || `exited with ${code}`);
    });
    child.stdin.end(prompt);
    return job;
  }

  stop(wt: Worktree): void {
    this.procs.get(wt.id)?.kill('SIGTERM');
  }
}
