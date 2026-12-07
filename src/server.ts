import { randomBytes } from 'node:crypto';
import { type FSWatcher, watch } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { type DiffMode, type Worktree, currentBranch, diffWorktree, discoverWorktrees, git } from './git.ts';
import { loadConfig } from './config.ts';
import {
  GitHubError,
  type PrList,
  type PrListKind,
  addPendingComment,
  discardPendingReview,
  getPullRequest,
  listPullRequests,
  parsePrRef,
  postSingleComment,
  replyToThread,
  setThreadResolved,
  startPendingReview,
  submitPrReview,
} from './github.ts';
import { type Actor, ReviewError, STATUSES, type Status, Store, VERDICTS, type Verdict } from './store.ts';

export interface ServeOptions {
  roots: string[];
  port: number;
  /** Interface to listen on. Anything but loopback exposes revu to the network, guarded only by the token. */
  host?: string;
  actor: Actor;
}

const UI_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const HLJS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', '@highlightjs', 'cdn-assets');
const VENDOR_FILES: Record<string, string> = {
  '/vendor/highlight.js': join(HLJS_DIR, 'es', 'highlight.min.js'),
  '/vendor/github.css': join(HLJS_DIR, 'styles', 'github.min.css'),
  '/vendor/github-dark.css': join(HLJS_DIR, 'styles', 'github-dark.min.css'),
};
const TOKEN_FILE = join(homedir(), '.config', 'revu', 'token');
const MAX_BODY_BYTES = 1024 * 1024;
const DEBOUNCE_MS = 250;
// A PR list takes GitHub 15-20 seconds to build; reloads within this window reuse it.
const PR_LIST_TTL_MS = 120_000;
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/**
 * Serve the review UI on 127.0.0.1. API calls need the token printed at startup
 * (kept in ~/.config/revu/token so bookmarks survive restarts), since the server
 * can read any file in the watched worktrees.
 */
export async function serve(opts: ServeOptions): Promise<void> {
  const token = await loadToken();
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(opts.host ?? '127.0.0.1');
  let worktrees = await discoverWorktrees(opts.roots);
  const clients = new Set<ServerResponse>();
  const notify = debounced((repo: string) => {
    const payload = `data: ${JSON.stringify({ repo })}\n\n`;
    for (const c of clients) c.write(payload);
  });
  // git status and git diff are the slow calls (seconds across a hundred worktrees),
  // so results are kept per worktree until the watcher reports a change in it.
  const cache = new Map<string, Promise<unknown>>();
  const cached = <T>(key: string, compute: () => Promise<T>): Promise<T> => {
    let hit = cache.get(key) as Promise<T> | undefined;
    if (!hit) {
      hit = compute();
      cache.set(key, hit);
      hit.catch(() => cache.get(key) === hit && cache.delete(key));
    }
    return hit;
  };
  const onChange = (repo: string) => {
    for (const key of cache.keys()) if (key.startsWith(`${repo}:`)) cache.delete(key);
    notify(repo);
  };
  let watchers = watchAll(worktrees, onChange);

  // PR lists by kind, refetched after PR_LIST_TTL_MS, on request, or after revu writes to a PR.
  const prLists = new Map<PrListKind, { at: number; list: Promise<PrList> }>();
  const prList = (kind: PrListKind, refresh: boolean): Promise<PrList> => {
    const hit = prLists.get(kind);
    if (hit && !refresh && Date.now() - hit.at < PR_LIST_TTL_MS) return hit.list;
    const entry = { at: Date.now(), list: loadConfig().then((config) => listPullRequests(kind, config)) };
    entry.list.catch(() => prLists.get(kind) === entry && prLists.delete(kind));
    prLists.set(kind, entry);
    return entry.list;
  };
  /** Run a write against a PR, then drop cached lists so approval and activity show the change. */
  const prWrite = async (fn: () => Promise<void>) => {
    await fn();
    prLists.clear();
    return { ok: true };
  };

  const byId = (id: unknown): Worktree => {
    const wt = worktrees.find((w) => w.id === id);
    if (!wt) throw new HttpError(404, `unknown repo ${String(id)}`);
    return wt;
  };

  const api: Record<string, (req: IncomingMessage, url: URL) => Promise<unknown>> = {
    'GET /api/repos': async () => ({ me: opts.actor, repos: await Promise.all(worktrees.map((wt) => cached(`${wt.id}:summary`, () => repoSummary(wt, opts.actor)))) }),

    'POST /api/rescan': async () => {
      worktrees = await discoverWorktrees(opts.roots);
      watchers.forEach((w) => w.close());
      cache.clear();
      watchers = watchAll(worktrees, onChange);
      return { count: worktrees.length };
    },

    'GET /api/diff': async (_req, url) => {
      const wt = byId(url.searchParams.get('repo'));
      const mode: DiffMode = url.searchParams.get('mode') === 'head' ? 'head' : 'unstaged';
      const store = new Store(wt);
      const [files, threads, reviews] = await Promise.all([
        cached(`${wt.id}:diff:${mode}`, () => diffWorktree(wt, mode)),
        store.listThreads(opts.actor),
        store.listReviews(opts.actor),
      ]);
      const pendingReview = reviews.find((r) => r.state === 'pending' && r.author === opts.actor.name) ?? null;
      return { repo: wt, files, threads, reviews, pendingReview };
    },

    'POST /api/comment': async (req) => {
      const b = await body(req);
      const store = new Store(byId(b.repo));
      const reviewId = b.startReview ? (await store.startReview(opts.actor)).id : str(b.reviewId, true);
      return store.addComment(opts.actor, {
        file: str(b.file),
        line: num(b.line),
        side: b.side === 'old' ? 'old' : 'new',
        body: str(b.body),
        suggestion: str(b.suggestion, true),
        reviewId,
      });
    },

    'POST /api/review/start': async (req) => {
      const b = await body(req);
      return new Store(byId(b.repo)).startReview(opts.actor);
    },

    'POST /api/review/submit': async (req) => {
      const b = await body(req);
      const verdict = oneOf<Verdict>(b.verdict, VERDICTS);
      return new Store(byId(b.repo)).submitReview(opts.actor, str(b.reviewId), verdict, str(b.summary, true) ?? '');
    },

    'POST /api/review/discard': async (req) => {
      const b = await body(req);
      await new Store(byId(b.repo)).discardReview(opts.actor, str(b.reviewId));
      return { ok: true };
    },

    'POST /api/reply': async (req) => {
      const b = await body(req);
      return new Store(byId(b.repo)).reply(opts.actor, str(b.threadId), str(b.body), {
        markAddressed: b.markAddressed === true,
        suggestion: str(b.suggestion, true),
      });
    },

    'POST /api/status': async (req) => {
      const b = await body(req);
      return new Store(byId(b.repo)).setStatus(opts.actor, str(b.threadId), oneOf<Status>(b.status, STATUSES));
    },

    'POST /api/apply': async (req) => {
      const b = await body(req);
      return new Store(byId(b.repo)).applySuggestion(opts.actor, str(b.threadId), str(b.messageId, true) ?? undefined);
    },

    'POST /api/delete': async (req) => {
      const b = await body(req);
      await new Store(byId(b.repo)).deleteThread(opts.actor, str(b.threadId));
      return { ok: true };
    },

    // ----- GitHub pull requests, through the gh CLI -----

    'GET /api/prs': async (_req, url) => {
      const kind = url.searchParams.get('kind') === 'review' ? 'review' : 'authored';
      return prList(kind, url.searchParams.get('refresh') === '1');
    },

    'GET /api/pr': async (_req, url) => getPullRequest(parsePrRef(url.searchParams.get('pr') ?? '')),

    'POST /api/pr/comment': async (req) => {
      const b = await body(req);
      const ref = parsePrRef(str(b.pr));
      const comment = {
        file: str(b.file),
        line: num(b.line),
        side: b.side === 'old' ? ('old' as const) : ('new' as const),
        body: str(b.body),
        suggestion: str(b.suggestion, true),
      };
      if (!comment.body.trim()) throw new HttpError(400, 'comment body is empty');
      if (!b.startReview && !b.reviewId) return prWrite(() => postSingleComment(ref, comment));
      return prWrite(async () => {
        const reviewId = str(b.reviewId, true) ?? (await startPendingReview(ref));
        await addPendingComment(reviewId, comment);
      });
    },

    'POST /api/pr/review/submit': async (req) => {
      const b = await body(req);
      const verdict = oneOf<Verdict>(b.verdict, VERDICTS);
      return prWrite(() => submitPrReview(parsePrRef(str(b.pr)), str(b.reviewId, true), verdict, str(b.summary, true) ?? ''));
    },

    'POST /api/pr/review/discard': async (req) => {
      const b = await body(req);
      return prWrite(() => discardPendingReview(str(b.reviewId)));
    },

    'POST /api/pr/reply': async (req) => {
      const b = await body(req);
      const text = str(b.body).trim();
      if (!text) throw new HttpError(400, 'reply body is empty');
      return prWrite(() => replyToThread(str(b.threadId), text));
    },

    'POST /api/pr/status': async (req) => {
      const b = await body(req);
      const status = oneOf<Status>(b.status, ['open', 'resolved']);
      return prWrite(() => setThreadResolved(str(b.threadId), status === 'resolved'));
    },
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      // On loopback, reject other Host headers so a malicious page cannot reach us through DNS
      // rebinding. Listening on the network means other names are expected; the token still guards the API.
      if (loopback && !/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host ?? '')) throw new HttpError(403, 'bad host');

      if (!url.pathname.startsWith('/api/')) return await serveStatic(url.pathname, res);

      const supplied = req.headers['x-revu-token'] ?? url.searchParams.get('token');
      if (supplied !== token) throw new HttpError(401, 'missing or wrong token');

      if (url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        res.write(': connected\n\n');
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
        req.on('close', () => {
          clearInterval(ping);
          clients.delete(res);
        });
        return;
      }

      const handler = api[`${req.method} ${url.pathname}`];
      if (!handler) throw new HttpError(404, 'not found');
      sendJson(res, 200, await handler(req, url));
    } catch (err) {
      if (err instanceof HttpError) sendJson(res, err.status, { error: err.message });
      else if (err instanceof ReviewError) sendJson(res, 400, { error: err.message });
      else if (err instanceof GitHubError) sendJson(res, 502, { error: `GitHub: ${err.message}` });
      else {
        console.error(err);
        sendJson(res, 500, { error: (err as Error).message });
      }
    }
  });

  const host = opts.host ?? '127.0.0.1';
  await new Promise<void>((resolve) => server.listen(opts.port, host, resolve));
  const port = (server.address() as { port: number }).port;
  console.log(`revu: watching ${worktrees.length} worktree(s) as ${opts.actor.name}`);
  console.log(`revu: http://127.0.0.1:${port}/?token=${token}`);
  if (!loopback) {
    for (const addr of lanAddresses()) console.log(`revu: http://${addr}:${port}/?token=${token}`);
    console.log('revu: listening on the network over plain HTTP; anyone with the token can read these repos and act on GitHub as you');
  }
}

/** IPv4 addresses of this machine's non-internal interfaces, for printing reachable URLs. */
function lanAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal)
    .map((a) => a!.address);
}

async function repoSummary(wt: Worktree, actor: Actor) {
  const [status, branch, threads] = await Promise.all([
    git(wt.path, ['status', '--porcelain', '-z']).catch(() => ''),
    currentBranch(wt),
    new Store(wt).listThreads(actor, { statuses: ['open', 'addressed'] }).catch(() => []),
  ]);
  return {
    ...wt,
    branch,
    changed: status.split('\0').filter(Boolean).length,
    open: threads.filter((t) => t.status === 'open').length,
    addressed: threads.filter((t) => t.status === 'addressed').length,
  };
}

/**
 * Watch each worktree and each shared git dir, reporting which worktree changed.
 * Inside .git only the index, HEAD and the review store matter; object writes
 * and lock churn are ignored.
 */
function watchAll(worktrees: Worktree[], notify: (repo: string) => void): FSWatcher[] {
  const watchers: FSWatcher[] = [];
  const add = (dir: string, onChange: (rel: string) => void) => {
    try {
      const w = watch(dir, { recursive: true }, (_event, file) => file && onChange(file.toString()));
      w.on('error', () => w.close());
      watchers.push(w);
    } catch {
      // A worktree removed since discovery; a rescan will drop it.
    }
  };

  for (const wt of worktrees) {
    add(wt.path, (rel) => {
      if (rel === '.git' || rel.startsWith(`.git${sep}`)) return;
      notify(wt.id);
    });
  }

  const byCommonDir = Map.groupBy(worktrees, (w) => w.commonDir);
  for (const [commonDir, group] of byCommonDir) {
    add(commonDir, (rel) => {
      const parts = rel.split(sep);
      if (rel.endsWith('.tmp') || parts.includes('lock')) return;
      if (parts[0] === 'revu' && parts[1] === 'worktrees' && parts[2]) return notify(parts[2]);
      const name = parts.at(-1);
      if (name === 'index' || name === 'HEAD') group.forEach((w) => notify(w.id));
    });
  }
  return watchers;
}

async function serveStatic(pathname: string, res: ServerResponse): Promise<void> {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const vendor = VENDOR_FILES[pathname];
  const full = vendor ?? join(UI_DIR, rel);
  if (!vendor && relative(UI_DIR, full).startsWith('..')) throw new HttpError(404, 'not found');
  const content = await readFile(full).catch(() => null);
  if (!content) throw new HttpError(404, 'not found');
  res.writeHead(200, {
    'content-type': CONTENT_TYPES[extname(full)] ?? 'application/octet-stream',
    // Vendored files only change with a dependency bump; our own UI files change while developing it.
    'cache-control': vendor ? 'max-age=86400' : 'no-store',
  });
  res.end(content);
}

async function loadToken(): Promise<string> {
  const existing = (await readFile(TOKEN_FILE, 'utf8').catch(() => '')).trim();
  if (existing) return existing;
  const token = randomBytes(16).toString('hex');
  await mkdir(dirname(TOKEN_FILE), { recursive: true });
  await writeFile(TOKEN_FILE, token + '\n', { mode: 0o600 });
  await chmod(TOKEN_FILE, 0o600);
  return token;
}

function debounced(fn: (key: string) => void): (key: string) => void {
  const timers = new Map<string, NodeJS.Timeout>();
  return (key) => {
    clearTimeout(timers.get(key));
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        fn(key);
      }, DEBOUNCE_MS),
    );
  };
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'body must be JSON');
  }
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

function str(v: unknown): string;
function str(v: unknown, optional: true): string | null;
function str(v: unknown, optional = false): string | null {
  if (typeof v === 'string') return v;
  if (optional && (v === undefined || v === null)) return null;
  throw new HttpError(400, 'expected a string field');
}

function num(v: unknown): number {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  throw new HttpError(400, 'expected an integer field');
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T {
  if (typeof v === 'string' && (allowed as readonly string[]).includes(v)) return v as T;
  throw new HttpError(400, `expected one of ${allowed.join(', ')}`);
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
