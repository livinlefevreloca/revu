import { type FSWatcher, watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Auth, setPasswordCommand } from './auth.ts';
import { type DiffMode, type Worktree, currentBranch, diffWorktree, discoverWorktrees, git } from './git.ts';
import { loadConfig, setAllPrRepo } from './config.ts';
import { ClaudeJobs, resolvePrompt } from './claude.ts';
import { abortOperation, conflictState, finishOperation, markResolved, mergeLeavingConflicts, saveConflictFile } from './conflicts.ts';
import { LocalGitError, checkoutPr, cloneFor, defaultBranch, listRefs, localBranchFor, mergeDefault, verifyBase, worktreeOnBranch } from './local.ts';
import { DEFAULT_DEPTH, MAX_DEPTH, connectedPullRequests } from './graph.ts';
import { GraphCache } from './graph-cache.ts';
import {
  GitHubError,
  type PrList,
  type PrListKind,
  addPendingComment,
  closePullRequest,
  markReadyForReview,
  discardPendingReview,
  getPullRequest,
  listPullRequests,
  mapLimit,
  parsePrRef,
  postSingleComment,
  refString,
  removeReviewRequests,
  requestReviewers,
  searchReviewers,
  replyToThread,
  runGh,
  setThreadResolved,
  startPendingReview,
  submitPrReview,
} from './github.ts';
import { PinError, PinStore } from './pins.ts';
import { PrSearch, type PrVersion } from './search.ts';
import { type Actor, ReviewError, STATUSES, type Status, Store, VERDICTS, type Verdict } from './store.ts';

export interface ServeOptions {
  roots: string[];
  port: number;
  /** Interface to listen on. Anything but loopback exposes revu to the network, guarded only by the password. */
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
/** Holds data/auth/, the password hash and cookie secret. */
const AUTH_HOME = join(homedir(), '.config', 'revu');
const MAX_BODY_BYTES = 1024 * 1024;
const DEBOUNCE_MS = 250;
// A PR list takes GitHub 15-20 seconds to build. Lists older than this are rebuilt in the
// background: at this interval while a browser is connected, or on the next request.
const PR_LIST_TTL_MS = 120_000;
const PR_LIST_KINDS: PrListKind[] = ['review', 'authored'];
// At startup the newest PRs of each list load on their own too, to show while the whole list loads.
const PR_FIRST_PAGE = 50;
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/**
 * Serve the review UI on 127.0.0.1. Everything needs a password sign-in (see auth.ts),
 * since the server can read any file in the watched worktrees and act on GitHub.
 */
export async function serve(opts: ServeOptions): Promise<void> {
  const auth = new Auth(AUTH_HOME);
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(opts.host ?? '127.0.0.1');
  let worktrees = await discoverWorktrees(opts.roots);
  const clients = new Set<ServerResponse>();
  const broadcast = (data: object) => {
    const payload = `data: ${JSON.stringify(data)}\n\n`;
    for (const c of clients) c.write(payload);
  };
  const notify = debounced((repo: string) => broadcast({ repo }));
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

  // PR lists by kind. Both load at startup, so the dashboard opens without waiting on GitHub.
  // A request gets the cached list at once, even a stale one; a stale list is rebuilt behind
  // it, and every finished build is announced on the event stream so open pages pick it up.
  const prLists = new Map<PrListKind, { at: number; list: PrList }>();
  const prBuilds = new Map<PrListKind, { gen: number; list: Promise<PrList> }>();
  let prGen = 0;
  const prSearch = new PrSearch();
  /** The newest PRs of each list, until the first whole list is in. */
  const prFirstPages = new Map<PrListKind, Promise<PrList>>();
  const buildPrList = (kind: PrListKind, fresh = false): Promise<PrList> => {
    const running = prBuilds.get(kind);
    // A forced build does not join one already running: that one may predate a write to GitHub.
    if (running && !fresh) return running.list;
    const gen = ++prGen;
    const list = loadConfig().then((config) => listPullRequests(kind, config));
    prBuilds.set(kind, { gen, list });
    list.then(
      (done) => {
        if (prBuilds.get(kind)?.gen !== gen) return; // a newer build replaced this one
        prBuilds.delete(kind);
        prFirstPages.delete(kind);
        prLists.set(kind, { at: Date.now(), list: done });
        broadcast({ prs: kind, fetchedAt: done.fetchedAt });
        // Have the text ready before anyone searches. Only new and changed PRs are loaded.
        prSearch.index(done.items).catch((err) => console.error(`revu: indexing the ${kind} PRs failed: ${(err as Error).message}`));
      },
      (err) => {
        if (prBuilds.get(kind)?.gen === gen) prBuilds.delete(kind);
        console.error(`revu: loading the ${kind} PR list failed: ${(err as Error).message}`);
      },
    );
    return list;
  };
  const prList = async (kind: PrListKind, refresh: boolean): Promise<PrList> => {
    const hit = prLists.get(kind);
    if (!hit || refresh) {
      const whole = buildPrList(kind, refresh);
      const first = refresh ? undefined : prFirstPages.get(kind);
      return first ? first.catch(() => whole) : whole;
    }
    if (Date.now() - hit.at >= PR_LIST_TTL_MS) buildPrList(kind).catch(() => {});
    return hit.list;
  };
  for (const kind of PR_LIST_KINDS) {
    const first = loadConfig().then((config) => listPullRequests(kind, config, undefined, PR_FIRST_PAGE));
    first.catch(() => {}); // a request falls back to the whole list
    prFirstPages.set(kind, first);
    buildPrList(kind).catch(() => {});
  }
  // Keep the lists fresh only while someone is looking; otherwise the next request catches up.
  setInterval(() => {
    if (clients.size) for (const kind of PR_LIST_KINDS) buildPrList(kind).catch(() => {});
  }, PR_LIST_TTL_MS).unref();
  /** Drop the cached lists and rebuild them; requests until then wait for the new ones. */
  const rebuildPrLists = () => {
    prLists.clear();
    prFirstPages.clear();
    for (const kind of PR_LIST_KINDS) buildPrList(kind, true).catch(() => {});
  };
  /** Run a write against a PR, then rebuild the lists so approval and activity show the change. */
  const prWrite = async (fn: () => Promise<void>) => {
    await fn();
    rebuildPrLists();
    return { ok: true };
  };

  /** Run a GitHub write on each PR, four at a time; one failing does not stop the rest. */
  const eachPr = async (prs: unknown, fn: (ref: ReturnType<typeof parsePrRef>) => Promise<void>) => {
    if (!Array.isArray(prs) || !prs.length || prs.length > 50) throw new HttpError(400, 'name between 1 and 50 pull requests');
    const refs = prs.map((p) => parsePrRef(str(p)));
    const results = await mapLimit(refs, 4, async (ref) => {
      try {
        await fn(ref);
        return { ref: refString(ref), error: null as string | null };
      } catch (err) {
        return { ref: refString(ref), error: (err as Error).message };
      }
    });
    if (results.some((r) => !r.error)) rebuildPrLists();
    return results;
  };

  const claude = new ClaudeJobs();
  const graphCache = new GraphCache();
  const pins = new PinStore();
  /** Change the pins, and tell every open page to reload them. */
  const pinWrite = async <T>(fn: () => Promise<T>) => {
    const result = await fn();
    broadcast({ pins: true });
    return result;
  };

  /** Find worktrees again, e.g. after one was added, and watch the new set. */
  const rescan = async () => {
    worktrees = await discoverWorktrees(opts.roots);
    watchers.forEach((w) => w.close());
    cache.clear();
    watchers = watchAll(worktrees, onChange);
  };

  const byId = (id: unknown): Worktree => {
    const wt = worktrees.find((w) => w.id === id);
    if (!wt) throw new HttpError(404, `unknown repo ${String(id)}`);
    return wt;
  };

  const api: Record<string, (req: IncomingMessage, url: URL) => Promise<unknown>> = {
    'GET /api/repos': async () => ({ me: opts.actor, repos: await Promise.all(worktrees.map((wt) => cached(`${wt.id}:summary`, () => repoSummary(wt, opts.actor)))) }),

    'POST /api/rescan': async () => {
      await rescan();
      return { count: worktrees.length };
    },

    'GET /api/diff': async (_req, url) => {
      const wt = byId(url.searchParams.get('repo'));
      const m = url.searchParams.get('mode');
      const mode: DiffMode = m === 'head' || m === 'base' ? m : 'unstaged';
      // Base mode diffs against a ref chosen in this browser, origin's default branch unless set.
      let base: string | null = null;
      if (mode === 'base') {
        base = url.searchParams.get('base') || `origin/${await defaultBranch(wt)}`;
        await verifyBase(wt, base);
      }
      const store = new Store(wt);
      const [files, threads, reviews] = await Promise.all([
        cached(`${wt.id}:diff:${mode}:${base ?? ''}`, () => diffWorktree(wt, mode, base ?? undefined)),
        store.listThreads(opts.actor),
        store.listReviews(opts.actor),
      ]);
      const pendingReview = reviews.find((r) => r.state === 'pending' && r.author === opts.actor.name) ?? null;
      return { repo: wt, files, threads, reviews, pendingReview, base };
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

    // PRs connected to the given ones by mentions or a shared branch name.
    'GET /api/prs/graph': async (_req, url) => {
      const starts = (url.searchParams.get('prs') ?? '').split(',').filter(Boolean).map(parsePrRef);
      if (!starts.length || starts.length > 50) throw new HttpError(400, 'give between 1 and 50 pull requests');
      const depth = Number(url.searchParams.get('depth') ?? DEFAULT_DEPTH);
      if (!Number.isInteger(depth) || depth < 0 || depth > MAX_DEPTH) throw new HttpError(400, `depth must be 0 to ${MAX_DEPTH}`);
      // Answered from the cache unless the page asks for it fresh (its Refresh button).
      const key = GraphCache.key(starts.map(refString), depth);
      const cached = url.searchParams.get('refresh') === '1' ? undefined : await graphCache.get(key);
      if (cached) return cached;
      const graph = await connectedPullRequests(starts, await loadConfig(), undefined, depth);
      await graphCache.set(key, graph);
      return graph;
    },

    // Which of the given PRs have each term in their descriptions, comments, files and so on.
    'POST /api/prs/search': async (req) => {
      const b = await body(req);
      if (!Array.isArray(b.terms) || !Array.isArray(b.prs) || b.terms.length > 20) throw new HttpError(400, 'expected prs and up to 20 terms');
      const prs: PrVersion[] = b.prs.map((p) => {
        parsePrRef(str(p?.ref));
        return { ref: p.ref, updatedAt: str(p.updatedAt) };
      });
      return { hits: await prSearch.search(prs, b.terms.map((t) => str(t))) };
    },

    // ----- pinned views -----

    'GET /api/pins': async () => ({ pins: await pins.list() }),

    'POST /api/pins': async (req) => {
      const b = await body(req);
      return pinWrite(() => pins.add({ name: str(b.name), hash: str(b.hash), filter: str(b.filter, true) ?? '', group: str(b.group, true) }));
    },

    'POST /api/pins/rename': async (req) => {
      const b = await body(req);
      return pinWrite(() => pins.rename(str(b.id), str(b.name)));
    },

    'POST /api/pins/update': async (req) => {
      const b = await body(req);
      return pinWrite(() => pins.update(str(b.id), { hash: str(b.hash), filter: str(b.filter, true) ?? '', group: str(b.group, true) }));
    },

    'POST /api/pins/delete': async (req) => {
      const b = await body(req);
      await pinWrite(() => pins.remove(str(b.id)));
      return { ok: true };
    },

    // Show every open PR in a repo on the review list, or only the ones the viewer is asked on.
    'POST /api/prs/all-repos': async (req) => {
      const b = await body(req);
      const allPrRepos = await setAllPrRepo(str(b.repo), b.on === true);
      rebuildPrLists();
      return { ok: true, allPrRepos };
    },

    'GET /api/pr': async (_req, url) => getPullRequest(parsePrRef(url.searchParams.get('pr') ?? '')),

    // ----- local git: PR worktrees, merging the default branch, bases to diff against -----

    // Whether a PR's branch is checked out locally, and whether there is a clone to check it out into.
    'GET /api/pr/local': async (_req, url) => {
      const ref = parsePrRef(url.searchParams.get('pr') ?? '');
      const clone = await cloneFor(worktrees, `${ref.owner}/${ref.repo}`);
      if (!clone) return { clone: null, repo: null };
      const branch = localBranchFor({ number: ref.number, headRefName: url.searchParams.get('head') ?? '', crossRepository: url.searchParams.get('cross') === '1' });
      const path = branch ? await worktreeOnBranch(clone, branch) : null;
      return { clone: clone.path, repo: worktrees.find((w) => w.path === path)?.id ?? null };
    },

    // Check a PR's branch out into <clone>/.worktrees/, or find the worktree that has it.
    'POST /api/pr/checkout': async (req) => {
      const ref = parsePrRef(str((await body(req)).pr));
      const repo = `${ref.owner}/${ref.repo}`;
      const clone = await cloneFor(worktrees, repo);
      if (!clone) throw new HttpError(404, `no clone of ${repo} under ${opts.roots.join(', ')}`);
      const info = JSON.parse(await runGh(['pr', 'view', String(ref.number), '-R', repo, '--json', 'headRefName,isCrossRepository']));
      const result = await checkoutPr(clone, { number: ref.number, headRefName: info.headRefName, crossRepository: info.isCrossRepository });
      if (result.created) await rescan();
      const wt = worktrees.find((w) => w.path === result.path);
      if (!wt) throw new HttpError(500, `checked out ${result.branch} at ${result.path}, but it is not under the watched roots`);
      return { ...result, repo: wt.id };
    },

    // Fetch origin's default branch and merge it into this worktree's branch; never pushes.
    'POST /api/worktree/merge-default': async (req) => {
      const wt = byId((await body(req)).repo);
      const result = await mergeDefault(wt);
      onChange(wt.id);
      return result;
    },

    // ----- merge conflicts: resolving a PR's conflicts with its base in a local worktree -----

    // Check the PR out (or reuse its worktree) and merge its base in, leaving conflicts for the resolver.
    'POST /api/pr/resolve-start': async (req) => {
      const ref = parsePrRef(str((await body(req)).pr));
      const repo = `${ref.owner}/${ref.repo}`;
      const clone = await cloneFor(worktrees, repo);
      if (!clone) throw new HttpError(404, `no clone of ${repo} under ${opts.roots.join(', ')}`);
      const info = JSON.parse(await runGh(['pr', 'view', String(ref.number), '-R', repo, '--json', 'headRefName,baseRefName,isCrossRepository']));
      const checkout = await checkoutPr(clone, { number: ref.number, headRefName: info.headRefName, crossRepository: info.isCrossRepository });
      if (checkout.created) await rescan();
      const wt = worktrees.find((w) => w.path === checkout.path);
      if (!wt) throw new HttpError(500, `checked out ${checkout.branch} at ${checkout.path}, but it is not under the watched roots`);
      const merge = await mergeLeavingConflicts(wt, info.baseRefName);
      onChange(wt.id);
      return { repo: wt.id, path: wt.path, branch: checkout.branch, ...merge };
    },

    'GET /api/conflicts': async (_req, url) => {
      const wt = byId(url.searchParams.get('repo'));
      return { repo: wt, ...(await conflictState(wt)), claude: claude.get(wt) };
    },

    'POST /api/conflicts/save': async (req) => {
      const b = await body(req);
      const wt = byId(b.repo);
      await saveConflictFile(wt, str(b.path), typeof b.content === 'string' ? b.content : '');
      return { ok: true };
    },

    'POST /api/conflicts/mark': async (req) => {
      const b = await body(req);
      await markResolved(byId(b.repo), str(b.path));
      return { ok: true };
    },

    'POST /api/conflicts/finish': async (req) => ({ message: await finishOperation(byId((await body(req)).repo)) }),

    'POST /api/conflicts/abort': async (req) => ({ message: await abortOperation(byId((await body(req)).repo)) }),

    // Have Claude Code resolve the files that still have markers; the page hears back on the event stream.
    'POST /api/conflicts/claude': async (req) => {
      const wt = byId((await body(req)).repo);
      const state = await conflictState(wt);
      const files = state.files.filter((f) => f.conflicts > 0).map((f) => f.path);
      if (!files.length) throw new HttpError(400, 'no conflict markers left to resolve');
      const prompt = resolvePrompt(files, state.operation ?? 'merge', state.theirs);
      try {
        return claude.start(wt, files, prompt, () => {
          onChange(wt.id);
          broadcast({ claude: wt.id });
        });
      } catch (err) {
        throw new HttpError(409, (err as Error).message);
      }
    },

    'POST /api/conflicts/claude/stop': async (req) => {
      claude.stop(byId((await body(req)).repo));
      return { ok: true };
    },

    // Bases to offer in base mode, and origin's default branch.
    'GET /api/refs': async (_req, url) => {
      const wt = byId(url.searchParams.get('repo'));
      const [refs, def] = await Promise.all([listRefs(wt), defaultBranch(wt).catch(() => null)]);
      return { refs, defaultBranch: def };
    },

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

    // People and teams to ask for a review, matching what was typed.
    'GET /api/pr/reviewers': async (_req, url) => {
      const q = (url.searchParams.get('q') ?? '').trim();
      if (!q || q.length > 100) throw new HttpError(400, 'type part of a name');
      return { reviewers: await searchReviewers(parsePrRef(url.searchParams.get('pr') ?? ''), q) };
    },

    'POST /api/pr/reviewers': async (req) => {
      const b = await body(req);
      const ref = parsePrRef(str(b.pr));
      const reviewers = reviewerList(b.reviewers);
      return prWrite(() => (b.remove === true ? removeReviewRequests(ref, reviewers) : requestReviewers(ref, reviewers)));
    },

    // Ask the same people on several PRs. Each PR succeeds or fails on its own.
    'POST /api/prs/reviewers': async (req) => {
      const b = await body(req);
      const reviewers = reviewerList(b.reviewers);
      return { results: await eachPr(b.prs, (ref) => requestReviewers(ref, reviewers)) };
    },

    // Approve, close, or mark ready for review several PRs. Never merges.
    'POST /api/prs/bulk': async (req) => {
      const b = await body(req);
      const act = BULK_ACTIONS[str(b.action)];
      if (!act) throw new HttpError(400, `action must be one of ${Object.keys(BULK_ACTIONS).join(', ')}`);
      return { results: await eachPr(b.prs, act) };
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
      // rebinding. Listening on the network means other names are expected; the password still guards everything.
      if (loopback && !/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host ?? '')) throw new HttpError(403, 'bad host');

      if (await auth.gate(req, res, url)) return;

      if (!url.pathname.startsWith('/api/')) return await serveStatic(url.pathname, res);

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
      else if (err instanceof ReviewError || err instanceof LocalGitError || err instanceof PinError) sendJson(res, 400, { error: err.message });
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
  console.log(`revu: http://127.0.0.1:${port}/`);
  if (!loopback) {
    for (const addr of lanAddresses()) console.log(`revu: http://${addr}:${port}/`);
    console.log('revu: listening on the network over plain HTTP; anyone with the password can read these repos and act on GitHub as you');
  }
  if (!(await auth.configured())) console.log(`revu: closed until a password is set: ${setPasswordCommand(AUTH_HOME)}`);
}

/** IPv4 addresses of this machine's non-internal interfaces, for printing reachable URLs. */
const BULK_ACTIONS: Record<string, (ref: ReturnType<typeof parsePrRef>) => Promise<void>> = {
  approve: (ref) => submitPrReview(ref, null, 'approve', ''),
  close: (ref) => closePullRequest(ref),
  ready: (ref) => markReadyForReview(ref),
};

/** People and teams from a request body: [{ kind: "user" | "team", login }]. */
function reviewerList(value: unknown): { kind: 'user' | 'team'; login: string }[] {
  const list = Array.isArray(value) ? value.map((r: any) => ({ kind: r?.kind === 'team' ? ('team' as const) : ('user' as const), login: str(r?.login) })) : [];
  if (!list.length || list.length > 20) throw new HttpError(400, 'name between 1 and 20 reviewers');
  return list;
}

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
