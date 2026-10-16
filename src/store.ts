import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { type Anchor, type Location, type Side, captureAnchor, relocate } from './anchor.ts';
import { type Worktree, headSha, readHeadFile, readWorkingFile, safeJoin, splitLines } from './git.ts';
import { renderReviewFile } from './render.ts';

export type ActorKind = 'human' | 'agent';
export const STATUSES = ['open', 'addressed', 'resolved'] as const;
export const VERDICTS = ['comment', 'request_changes', 'approve'] as const;

export type Status = (typeof STATUSES)[number];
export type Verdict = (typeof VERDICTS)[number];

export interface Actor {
  name: string;
  kind: ActorKind;
}

export interface Message {
  id: string;
  author: string;
  authorKind: ActorKind;
  body: string;
  /** Replacement text for the anchored line, shown with an Apply button. */
  suggestion: string | null;
  at: string;
}

export interface Thread {
  id: string;
  /** Null for a single comment posted outside any review. */
  reviewId: string | null;
  author: string;
  authorKind: ActorKind;
  file: string;
  anchor: Anchor;
  status: Status;
  resolvedBy: string | null;
  createdAt: string;
  updatedAt: string;
  messages: Message[];
}

export interface Review {
  id: string;
  author: string;
  authorKind: ActorKind;
  state: 'pending' | 'submitted';
  verdict: Verdict | null;
  summary: string;
  createdAt: string;
  submittedAt: string | null;
}

export type EventType = 'comment' | 'review_submitted' | 'reply' | 'status' | 'suggestion_applied' | 'thread_deleted';

export interface ReviewEvent {
  seq: number;
  at: string;
  type: EventType;
  actor: string;
  threadIds: string[];
  reviewId: string | null;
  status?: Status;
}

/** A thread as seen right now: where its anchor sits in the current file and the code around it. */
export interface ThreadView extends Thread {
  location: Location;
  /** True while the thread belongs to an unsubmitted review (only its author sees it). */
  pending: boolean;
  snippet: { start: number; lines: string[] } | null;
}

export interface NewComment {
  file: string;
  line: number;
  side?: Side;
  body: string;
  suggestion?: string | null;
  /** Add to this pending review; omit to post a single comment visible immediately. */
  reviewId?: string | null;
}

interface Meta {
  nextThread: number;
  nextReview: number;
  nextSeq: number;
  /** HEAD at the last sync; a change means a commit landed and resolved threads get archived. */
  head: string | null;
  /** Last event seq each actor has seen through the inbox. */
  seen: Record<string, number>;
}

/** Thrown for requests that break a review rule; the message is written for the caller to act on. */
export class ReviewError extends Error {}

const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const SNIPPET_RADIUS = 3;

/**
 * Review state for one worktree, stored as JSON under the repo's shared git dir
 * so it is never committed and survives `git clean -fdx`:
 *
 *   <common-dir>/revu/worktrees/<worktree-id>/{threads/,reviews/,events.jsonl,meta.json,REVIEW.md}
 *   <common-dir>/revu/archive/<worktree-id>/<commit>/   resolved threads, moved there on commit
 *
 * Any number of processes (web server, MCP servers, CLI) can use it at once:
 * writes hold a lock directory and replace files atomically.
 */
export class Store {
  readonly wt: Worktree;
  readonly root: string;
  readonly dir: string;

  constructor(wt: Worktree) {
    this.wt = wt;
    this.root = join(wt.commonDir, 'revu');
    this.dir = join(this.root, 'worktrees', wt.id);
  }

  get reviewFile(): string {
    return join(this.dir, 'REVIEW.md');
  }

  /** Threads the viewer can see, relocated against the current files, ordered by file then line. */
  async listThreads(viewer: Actor, filter: { statuses?: Status[]; file?: string } = {}): Promise<ThreadView[]> {
    await this.sync();
    const reviews = await this.reviewMap();
    const threads = (await this.readAll<Thread>('threads')).filter(
      (t) =>
        isVisible(t, reviews, viewer) &&
        (!filter.statuses || filter.statuses.includes(t.status)) &&
        (!filter.file || t.file === filter.file),
    );
    const views = await this.toViews(threads, reviews);
    return views.sort(
      (a, b) => a.file.localeCompare(b.file) || (a.location.line ?? 0) - (b.location.line ?? 0) || a.id.localeCompare(b.id),
    );
  }

  async getThread(viewer: Actor, id: string): Promise<ThreadView> {
    const reviews = await this.reviewMap();
    const thread = await this.readThread(id);
    if (!isVisible(thread, reviews, viewer)) throw new ReviewError(`thread ${id} not found`);
    return (await this.toViews([thread], reviews))[0];
  }

  async listReviews(viewer: Actor): Promise<Review[]> {
    const reviews = await this.readAll<Review>('reviews');
    return reviews
      .filter((r) => r.state === 'submitted' || r.author === viewer.name)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** The actor's pending review, created if they have none. */
  async startReview(actor: Actor): Promise<Review> {
    return this.write(async (meta) => {
      const existing = (await this.readAll<Review>('reviews')).find(
        (r) => r.state === 'pending' && r.author === actor.name,
      );
      if (existing) return { result: existing };
      const review: Review = {
        id: `r_${pad(meta.nextReview++)}`,
        author: actor.name,
        authorKind: actor.kind,
        state: 'pending',
        verdict: null,
        summary: '',
        createdAt: now(),
        submittedAt: null,
      };
      await this.writeJson(join('reviews', `${review.id}.json`), review);
      return { result: review };
    });
  }

  /** Open a thread on a line of the working file ("new") or of HEAD ("old", for deleted lines). */
  async addComment(actor: Actor, input: NewComment): Promise<ThreadView> {
    const body = input.body.trim();
    if (!body) throw new ReviewError('comment body is empty');
    const side = input.side ?? 'new';
    safeJoin(this.wt.path, input.file);
    const content = side === 'new' ? await readWorkingFile(this.wt, input.file) : await readHeadFile(this.wt, input.file);
    if (content === null) {
      throw new ReviewError(`${input.file} does not exist ${side === 'new' ? 'in the working tree' : 'at HEAD'}`);
    }
    let anchor: Anchor;
    try {
      anchor = captureAnchor(splitLines(content), input.line, side);
    } catch (err) {
      throw new ReviewError(`${input.file}: ${(err as Error).message}`);
    }

    const thread = await this.write(async (meta) => {
      let event: Omit<ReviewEvent, 'seq' | 'at'> | undefined;
      if (input.reviewId) {
        const review = await this.readReview(input.reviewId);
        if (review.author !== actor.name || review.state !== 'pending') {
          throw new ReviewError(`review ${input.reviewId} is not your pending review`);
        }
      }
      const at = now();
      const t: Thread = {
        id: `t_${pad(meta.nextThread++)}`,
        reviewId: input.reviewId ?? null,
        author: actor.name,
        authorKind: actor.kind,
        file: input.file,
        anchor,
        status: 'open',
        resolvedBy: null,
        createdAt: at,
        updatedAt: at,
        messages: [message(actor, 1, body, input.suggestion)],
      };
      await this.writeJson(join('threads', `${t.id}.json`), t);
      // Comments in a pending review stay silent until the review is submitted.
      if (!input.reviewId) event = { type: 'comment', actor: actor.name, threadIds: [t.id], reviewId: null };
      return { result: t, event };
    });
    return this.getThread(actor, thread.id);
  }

  /** Publish a pending review: its threads become visible and the other side is notified. */
  async submitReview(actor: Actor, reviewId: string, verdict: Verdict, summary = ''): Promise<Review> {
    return this.write(async () => {
      const review = await this.readReview(reviewId);
      if (review.author !== actor.name) throw new ReviewError(`review ${reviewId} belongs to ${review.author}`);
      if (review.state !== 'pending') throw new ReviewError(`review ${reviewId} was already submitted`);
      const threadIds = (await this.readAll<Thread>('threads')).filter((t) => t.reviewId === reviewId).map((t) => t.id);
      if (threadIds.length === 0 && !summary.trim() && verdict === 'comment') {
        throw new ReviewError('a review needs at least one comment, a summary, or a verdict other than "comment"');
      }
      const submitted: Review = { ...review, state: 'submitted', verdict, summary: summary.trim(), submittedAt: now() };
      await this.writeJson(join('reviews', `${reviewId}.json`), submitted);
      return {
        result: submitted,
        event: { type: 'review_submitted', actor: actor.name, threadIds, reviewId },
      };
    });
  }

  /** Throw away a pending review and every comment in it. */
  async discardReview(actor: Actor, reviewId: string): Promise<void> {
    await this.write(async () => {
      const review = await this.readReview(reviewId);
      if (review.author !== actor.name || review.state !== 'pending') {
        throw new ReviewError(`review ${reviewId} is not your pending review`);
      }
      for (const t of await this.readAll<Thread>('threads')) {
        if (t.reviewId === reviewId) await rm(join(this.dir, 'threads', `${t.id}.json`));
      }
      await rm(join(this.dir, 'reviews', `${reviewId}.json`));
      return { result: undefined };
    });
  }

  /**
   * Reply to a thread. Replying reopens a resolved thread; the thread's author
   * replying to an addressed thread sends it back to open; anyone else can mark
   * it addressed in the same step.
   */
  async reply(
    actor: Actor,
    threadId: string,
    body: string,
    opts: { markAddressed?: boolean; suggestion?: string | null } = {},
  ): Promise<ThreadView> {
    const text = body.trim();
    if (!text) throw new ReviewError('reply body is empty');
    await this.write(async () => {
      const t = await this.visibleThread(actor, threadId);
      const isAuthor = t.author === actor.name;
      if (opts.markAddressed && isAuthor) {
        throw new ReviewError(`you opened ${threadId}; resolve it instead of marking it addressed`);
      }
      t.messages.push(message(actor, t.messages.length + 1, text, opts.suggestion));
      const before = t.status;
      if (opts.markAddressed) t.status = 'addressed';
      else if (t.status === 'resolved' || (t.status === 'addressed' && isAuthor)) t.status = 'open';
      t.resolvedBy = null;
      t.updatedAt = now();
      await this.writeJson(join('threads', `${t.id}.json`), t);
      return {
        result: t,
        event: {
          type: 'reply',
          actor: actor.name,
          threadIds: [t.id],
          reviewId: t.reviewId,
          ...(before !== t.status ? { status: t.status } : {}),
        },
      };
    });
    return this.getThread(actor, threadId);
  }

  /**
   * Change a thread's status. Only the thread's author (or any human, as an
   * override) resolves; only someone other than the author marks addressed;
   * anyone can reopen.
   */
  async setStatus(actor: Actor, threadId: string, status: Status): Promise<ThreadView> {
    await this.write(async () => {
      const t = await this.visibleThread(actor, threadId);
      assertStatusChange(actor, t, status);
      if (t.status === status) return { result: t };
      t.status = status;
      t.resolvedBy = status === 'resolved' ? actor.name : null;
      t.updatedAt = now();
      await this.writeJson(join('threads', `${t.id}.json`), t);
      return { result: t, event: { type: 'status', actor: actor.name, threadIds: [t.id], reviewId: t.reviewId, status } };
    });
    return this.getThread(actor, threadId);
  }

  /** Delete a thread the actor opened, as long as nobody has replied to it. */
  async deleteThread(actor: Actor, threadId: string): Promise<void> {
    await this.write(async () => {
      const t = await this.visibleThread(actor, threadId);
      if (t.author !== actor.name) throw new ReviewError(`only ${t.author} can delete ${threadId}`);
      if (t.messages.length > 1) throw new ReviewError(`${threadId} has replies; resolve it instead`);
      await rm(join(this.dir, 'threads', `${t.id}.json`));
      const pending = t.reviewId ? (await this.readReview(t.reviewId)).state === 'pending' : false;
      return {
        result: undefined,
        event: pending ? undefined : { type: 'thread_deleted', actor: actor.name, threadIds: [t.id], reviewId: t.reviewId },
      };
    });
  }

  /** Replace the anchored line in the working file with a message's suggestion and mark the thread addressed. */
  async applySuggestion(actor: Actor, threadId: string, messageId?: string): Promise<ThreadView> {
    await this.write(async () => {
      const t = await this.visibleThread(actor, threadId);
      const msg = messageId
        ? t.messages.find((m) => m.id === messageId)
        : [...t.messages].reverse().find((m) => m.suggestion !== null);
      if (!msg || msg.suggestion === null) throw new ReviewError(`${threadId} has no suggestion to apply`);
      if (t.anchor.side !== 'new') throw new ReviewError('suggestions can only be applied to lines in the working tree');
      const content = await readWorkingFile(this.wt, t.file);
      const lines = content === null ? null : splitLines(content);
      const loc = relocate(t.anchor, lines);
      if (!lines || loc.line === null || loc.outdated) {
        throw new ReviewError(`the line ${threadId} points at has changed; apply the suggestion by hand`);
      }
      lines.splice(loc.line - 1, 1, ...msg.suggestion.split('\n'));
      const trailing = content!.endsWith('\n') ? '\n' : '';
      await atomicWrite(safeJoin(this.wt.path, t.file), lines.join('\n') + trailing);

      t.messages.push(message(actor, t.messages.length + 1, `Applied suggestion from ${msg.id}.`, null));
      if (t.author === actor.name) {
        t.status = 'resolved';
        t.resolvedBy = actor.name;
      } else {
        t.status = 'addressed';
      }
      t.updatedAt = now();
      await this.writeJson(join('threads', `${t.id}.json`), t);
      return {
        result: t,
        event: { type: 'suggestion_applied', actor: actor.name, threadIds: [t.id], reviewId: t.reviewId, status: t.status },
      };
    });
    return this.getThread(actor, threadId);
  }

  /** Events after a sequence number. */
  async events(since = 0): Promise<ReviewEvent[]> {
    const text = await readFile(join(this.dir, 'events.jsonl'), 'utf8').catch(() => '');
    return text
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as ReviewEvent)
      .filter((e) => e.seq > since);
  }

  /**
   * What other people did since the actor last checked: the threads they
   * commented on, replied to, or changed status on. Marks them seen unless peeking.
   */
  async inbox(actor: Actor, opts: { peek?: boolean } = {}): Promise<{ events: ReviewEvent[]; threads: ThreadView[]; reviews: Review[] }> {
    const meta = await this.readMeta();
    const events = (await this.events(meta.seen[actor.name] ?? 0)).filter((e) => e.actor !== actor.name);
    const ids = new Set(events.filter((e) => e.type !== 'thread_deleted').flatMap((e) => e.threadIds));
    const threads = (await this.listThreads(actor)).filter((t) => ids.has(t.id));
    const reviewIds = new Set(events.filter((e) => e.type === 'review_submitted').map((e) => e.reviewId));
    const reviews = (await this.listReviews(actor)).filter((r) => reviewIds.has(r.id));
    const last = events.at(-1)?.seq;
    if (!opts.peek && last !== undefined) {
      await this.write(async (m) => {
        m.seen[actor.name] = Math.max(m.seen[actor.name] ?? 0, last);
        return { result: undefined };
      });
    }
    return { events, threads, reviews };
  }

  /**
   * Archive resolved threads when HEAD has moved (a commit landed) and keep
   * REVIEW.md current. Cheap when nothing changed.
   */
  async sync(): Promise<void> {
    // Viewing a repo nobody has commented on must not create a store in it.
    if (!(await exists(this.dir))) return;
    const head = await headSha(this.wt);
    const meta = await this.readMeta();
    if (meta.head === head && (await exists(this.reviewFile))) return;
    await this.write(async (m) => {
      if (m.head !== null && head !== null && m.head !== head) {
        const dest = join(this.root, 'archive', this.wt.id, head);
        for (const t of await this.readAll<Thread>('threads')) {
          if (t.status !== 'resolved') continue;
          await mkdir(dest, { recursive: true });
          await rename(join(this.dir, 'threads', `${t.id}.json`), join(dest, `${t.id}.json`));
        }
      }
      m.head = head;
      return { result: undefined };
    });
  }

  /** Run a mutation under the lock, append its event, persist meta, and regenerate REVIEW.md. */
  private async write<T>(
    fn: (meta: Meta) => Promise<{ result: T; event?: Omit<ReviewEvent, 'seq' | 'at'> }>,
  ): Promise<T> {
    await mkdir(join(this.dir, 'threads'), { recursive: true });
    await mkdir(join(this.dir, 'reviews'), { recursive: true });
    const release = await acquireLock(join(this.root, 'lock'));
    try {
      const meta = await this.readMeta();
      // Record HEAD from the first write so a commit before the next sync still archives.
      if (meta.head === null) meta.head = await headSha(this.wt);
      const { result, event } = await fn(meta);
      if (event) {
        const full: ReviewEvent = { seq: meta.nextSeq++, at: now(), ...event };
        await appendFile(join(this.dir, 'events.jsonl'), JSON.stringify(full) + '\n');
      }
      await this.writeJson('meta.json', meta);
      await this.writeReviewFile();
      return result;
    } finally {
      await release();
    }
  }

  private async writeReviewFile(): Promise<void> {
    const reviews = await this.reviewMap();
    const visible = (await this.readAll<Thread>('threads')).filter(
      (t) => t.status !== 'resolved' && (!t.reviewId || reviews.get(t.reviewId)?.state === 'submitted'),
    );
    const views = await this.toViews(visible, reviews);
    views.sort((a, b) => a.file.localeCompare(b.file) || (a.location.line ?? 0) - (b.location.line ?? 0));
    const submitted = [...reviews.values()].filter((r) => r.state === 'submitted');
    await atomicWrite(this.reviewFile, renderReviewFile(this.wt, views, submitted));
  }

  private async toViews(threads: Thread[], reviews: Map<string, Review>): Promise<ThreadView[]> {
    const files = new Map<string, string[] | null>();
    const load = async (side: Side, file: string) => {
      const key = `${side}:${file}`;
      if (!files.has(key)) {
        const content = side === 'new' ? await readWorkingFile(this.wt, file) : await readHeadFile(this.wt, file);
        files.set(key, content === null ? null : splitLines(content));
      }
      return files.get(key)!;
    };
    return Promise.all(
      threads.map(async (t) => {
        const lines = await load(t.anchor.side, t.file);
        const location = relocate(t.anchor, lines);
        const snippet =
          lines && location.line !== null
            ? {
                start: Math.max(1, location.line - SNIPPET_RADIUS),
                lines: lines.slice(Math.max(0, location.line - 1 - SNIPPET_RADIUS), location.line + SNIPPET_RADIUS),
              }
            : null;
        const pending = !!t.reviewId && reviews.get(t.reviewId)?.state === 'pending';
        return { ...t, location, pending, snippet };
      }),
    );
  }

  private async visibleThread(actor: Actor, id: string): Promise<Thread> {
    const t = await this.readThread(id);
    if (!isVisible(t, await this.reviewMap(), actor)) throw new ReviewError(`thread ${id} not found`);
    return t;
  }

  private async readThread(id: string): Promise<Thread> {
    if (!/^t_\d+$/.test(id)) throw new ReviewError(`invalid thread id: ${id}`);
    const t = await this.readJson<Thread>(join('threads', `${id}.json`));
    if (!t) throw new ReviewError(`thread ${id} not found (it may have been archived after a commit)`);
    return t;
  }

  private async readReview(id: string): Promise<Review> {
    if (!/^r_\d+$/.test(id)) throw new ReviewError(`invalid review id: ${id}`);
    const r = await this.readJson<Review>(join('reviews', `${id}.json`));
    if (!r) throw new ReviewError(`review ${id} not found`);
    return r;
  }

  private async reviewMap(): Promise<Map<string, Review>> {
    return new Map((await this.readAll<Review>('reviews')).map((r) => [r.id, r]));
  }

  private async readMeta(): Promise<Meta> {
    const meta = await this.readJson<Meta>('meta.json');
    return meta ?? { nextThread: 1, nextReview: 1, nextSeq: 1, head: null, seen: {} };
  }

  private async readAll<T>(sub: 'threads' | 'reviews'): Promise<T[]> {
    const names = await readdir(join(this.dir, sub)).catch(() => [] as string[]);
    const items = await Promise.all(
      names.filter((n) => n.endsWith('.json')).map((n) => this.readJson<T>(join(sub, n))),
    );
    return items.filter((x) => x !== null) as T[];
  }

  private async readJson<T>(rel: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(join(this.dir, rel), 'utf8')) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  private async writeJson(rel: string, value: unknown): Promise<void> {
    await atomicWrite(join(this.dir, rel), JSON.stringify(value, null, 2) + '\n');
  }
}

/** Throw a ReviewError explaining why the actor cannot move the thread to this status. */
export function assertStatusChange(actor: Actor, t: Thread, status: Status): void {
  const isAuthor = t.author === actor.name;
  if (status === 'resolved' && !isAuthor && actor.kind !== 'human') {
    throw new ReviewError(
      `${t.author} opened ${t.id}, so only they can resolve it; reply and mark it addressed instead`,
    );
  }
  if (status === 'addressed' && isAuthor) {
    throw new ReviewError(`you opened ${t.id}; resolve it instead of marking it addressed`);
  }
}

function isVisible(t: Thread, reviews: Map<string, Review>, viewer: Actor): boolean {
  if (!t.reviewId) return true;
  const review = reviews.get(t.reviewId);
  return review?.state === 'submitted' || t.author === viewer.name;
}

function message(actor: Actor, n: number, body: string, suggestion?: string | null): Message {
  return { id: `m${n}`, author: actor.name, authorKind: actor.kind, body, suggestion: suggestion ?? null, at: now() };
}

/** Write a file by renaming a temp file over it, so readers never see a partial write. */
export async function atomicWrite(path: string, content: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, content);
  await rename(tmp, path);
}

/**
 * Cross-process lock using an exclusive mkdir. A lock left behind by a dead
 * process, or held longer than any write should take, is broken.
 */
async function acquireLock(path: string): Promise<() => Promise<void>> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      await mkdir(path);
      await writeFile(join(path, 'owner'), String(process.pid));
      return () => rm(path, { recursive: true, force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (await isStaleLock(path)) {
        await rm(path, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for review lock ${path}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

async function isStaleLock(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => null);
  if (!info) return false;
  if (Date.now() - info.mtimeMs > LOCK_STALE_MS) return true;
  const pid = Number(await readFile(join(path, 'owner'), 'utf8').catch(() => ''));
  // The owner file is written just after mkdir; a missing pid means it is still being taken.
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null)) !== null;
}

function pad(n: number): string {
  return String(n).padStart(4, '0');
}

function now(): string {
  return new Date().toISOString();
}
