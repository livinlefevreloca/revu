import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { type Actor, ReviewError, Store } from '../src/store.ts';
import { makeRepo, run, write } from './helpers.ts';

const adam: Actor = { name: 'adam', kind: 'human' };
const claude: Actor = { name: 'claude', kind: 'agent' };
const reviewer: Actor = { name: 'claude-reviewer', kind: 'agent' };

test('stores under the shared git dir and writes REVIEW.md', async () => {
  const wt = await makeRepo();
  const store = new Store(wt);
  const t = await store.addComment(adam, { file: 'app.py', line: 2, body: 'rename b' });

  assert.equal(t.id, 't_0001');
  assert.ok(store.dir.startsWith(join(wt.path, '.git', 'revu')));
  assert.equal(run(wt.path, 'status', '--porcelain'), '');
  const md = readFileSync(store.reviewFile, 'utf8');
  assert.match(md, /t_0001 · app.py:2 · open/);
  assert.match(md, />    2 \| b/);
});

test('viewing an untouched repo creates no store', async () => {
  const wt = await makeRepo();
  const store = new Store(wt);
  assert.deepEqual(await store.listThreads(adam), []);
  assert.equal(existsSync(join(wt.path, '.git', 'revu')), false);
});

test('pending review comments are private until submitted, then notify the other side', async () => {
  const wt = await makeRepo();
  const store = new Store(wt);
  const review = await store.startReview(adam);
  assert.equal((await store.startReview(adam)).id, review.id, 'reuses the pending review');
  await store.addComment(adam, { file: 'app.py', line: 3, body: 'one', reviewId: review.id });

  assert.equal((await store.listThreads(claude)).length, 0);
  assert.equal((await store.listThreads(adam))[0].pending, true);
  assert.doesNotMatch(readFileSync(store.reviewFile, 'utf8'), /one/);
  assert.equal((await store.inbox(claude, { peek: true })).events.length, 0);

  await store.submitReview(adam, review.id, 'request_changes', 'needs work');
  const inbox = await store.inbox(claude);
  assert.deepEqual(inbox.threads.map((t) => t.id), ['t_0001']);
  assert.equal(inbox.reviews[0].verdict, 'request_changes');
  assert.equal((await store.inbox(claude)).events.length, 0, 'marked seen');
  assert.equal((await store.inbox(adam)).events.length, 0, 'own activity is not news');
});

test('only another party marks addressed; only the author or a human resolves', async () => {
  const wt = await makeRepo();
  const store = new Store(wt);
  const mine = await store.addComment(adam, { file: 'app.py', line: 1, body: 'fix' });

  await assert.rejects(store.setStatus(adam, mine.id, 'addressed'), ReviewError);
  await assert.rejects(store.setStatus(claude, mine.id, 'resolved'), /only they can resolve/);
  assert.equal((await store.reply(claude, mine.id, 'done', { markAddressed: true })).status, 'addressed');
  assert.equal((await store.reply(adam, mine.id, 'not quite')).status, 'open', 'author pushback reopens');
  await store.setStatus(claude, mine.id, 'addressed');
  assert.equal((await store.setStatus(adam, mine.id, 'resolved')).resolvedBy, 'adam');
  assert.equal((await store.reply(claude, mine.id, 'one more thing')).status, 'open', 'reply reopens');

  const theirs = await store.addComment(reviewer, { file: 'app.py', line: 2, body: 'nit' });
  await assert.rejects(store.setStatus(claude, theirs.id, 'resolved'), ReviewError);
  assert.equal((await store.setStatus(adam, theirs.id, 'resolved')).status, 'resolved', 'human override');
});

test('threads follow their line as the working file changes', async () => {
  const wt = await makeRepo();
  const store = new Store(wt);
  const t = await store.addComment(adam, { file: 'app.py', line: 4, body: 'about d' });
  write(wt, 'app.py', 'new\nnew\na\nb\nc\nd\ne\nf\ng\n');
  assert.deepEqual((await store.getThread(claude, t.id)).location, { line: 6, outdated: false });
  write(wt, 'app.py', 'new\nnew\na\nb\nc\nD!\ne\nf\ng\n');
  assert.deepEqual((await store.getThread(claude, t.id)).location, { line: 6, outdated: true });
});

test('apply_suggestion rewrites the line and marks the thread addressed', async () => {
  const wt = await makeRepo();
  const store = new Store(wt);
  const t = await store.addComment(reviewer, { file: 'app.py', line: 2, body: 'use B', suggestion: 'B\nB2' });
  const after = await store.applySuggestion(adam, t.id);
  assert.equal(readFileSync(join(wt.path, 'app.py'), 'utf8'), 'a\nB\nB2\nc\nd\ne\nf\ng\n');
  assert.equal(after.status, 'addressed');
});

test('resolved threads are archived when a commit lands; open ones stay', async () => {
  const wt = await makeRepo();
  const store = new Store(wt);
  const keep = await store.addComment(adam, { file: 'app.py', line: 1, body: 'keep' });
  const done = await store.addComment(adam, { file: 'app.py', line: 2, body: 'done' });
  await store.setStatus(adam, done.id, 'resolved');

  write(wt, 'app.py', 'a\nb\nc\nd\ne\nf\ng\nh\n');
  run(wt.path, 'commit', '-qam', 'more');
  const ids = (await store.listThreads(adam)).map((t) => t.id);
  assert.deepEqual(ids, [keep.id]);
  const head = run(wt.path, 'rev-parse', 'HEAD').trim();
  assert.deepEqual(readdirSync(join(store.root, 'archive', wt.id, head)), [`${done.id}.json`]);

  const next = await store.addComment(adam, { file: 'app.py', line: 3, body: 'new' });
  assert.equal(next.id, 't_0003', 'ids are never reused');
});

test('comments on deleted lines anchor against HEAD', async () => {
  const wt = await makeRepo();
  const store = new Store(wt);
  write(wt, 'app.py', 'a\nc\nd\ne\nf\ng\n');
  const t = await store.addComment(adam, { file: 'app.py', line: 2, side: 'old', body: 'why remove b?' });
  assert.deepEqual(t.location, { line: 2, outdated: false });
  await assert.rejects(store.addComment(adam, { file: 'app.py', line: 99, body: 'x' }), /out of range/);
  await assert.rejects(store.addComment(adam, { file: '../x', line: 1, body: 'x' }), /escapes/);
});

test('concurrent writers never lose a thread', async () => {
  const wt = await makeRepo();
  const stores = [new Store(wt), new Store(wt), new Store(wt)];
  await Promise.all(
    Array.from({ length: 15 }, (_, i) => stores[i % 3].addComment(adam, { file: 'app.py', line: 1, body: `c${i}` })),
  );
  const ids = (await stores[0].listThreads(adam)).map((t) => t.id);
  assert.equal(new Set(ids).size, 15);
});
