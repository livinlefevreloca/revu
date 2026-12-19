import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_CONFIG } from '../src/config.ts';
import type { GhRunner } from '../src/github.ts';
import { HUB_LINKS, connectedPullRequests, mentionsIn } from '../src/graph.ts';

interface FakePr {
  branch?: string;
  body?: string;
  comments?: string[];
  reviews?: { body: string; comments: string[] }[];
  mentionedBy?: string[];
}

const start = (n: number, repo = 'app') => ({ owner: 'acme', repo, number: n });

/** A fake GitHub holding the given PRs by ref. `failBatches` makes every query for several PRs fail. */
function github(prs: Record<string, FakePr>, { failBatches = false } = {}) {
  const loaded: string[] = [];
  const searches: string[] = [];
  const split = (ref: string) => ({ number: Number(ref.split('/')[2]), repository: { nameWithOwner: ref.split('/').slice(0, 2).join('/') } });
  const gh: GhRunner = async (_args, input: any) => {
    if (input.variables.q) {
      searches.push(input.variables.q);
      const branch = /head:"([^"]+)"/.exec(input.variables.q)![1];
      const nodes = Object.entries(prs).filter(([, p]) => p.branch?.startsWith(branch)).map(([ref, p]) => ({ ...split(ref), headRefName: p.branch }));
      return JSON.stringify({ data: { search: { nodes } } });
    }
    const urls = Object.values(input.variables) as string[];
    if (failBatches && urls.length > 1) throw new Error('timeout');
    const data: Record<string, unknown> = { viewer: { login: 'me' } };
    urls.forEach((url, i) => {
      const ref = url.replace('https://github.com/', '').replace('/pull/', '/');
      loaded.push(ref);
      const p = prs[ref];
      data[`p${i}`] = p
        ? {
            ...split(ref),
            title: ref,
            url,
            state: 'OPEN',
            createdAt: '2026-11-01T10:00:00Z',
            updatedAt: '2026-11-01T10:00:00Z',
            headRefName: p.branch ?? `b-${ref}`,
            baseRefName: 'main',
            author: { login: 'me' },
            body: p.body ?? '',
            issueComments: { nodes: (p.comments ?? []).map((body) => ({ body })) },
            reviewBodies: { nodes: (p.reviews ?? []).map((r) => ({ body: r.body, comments: { nodes: r.comments.map((body) => ({ body })) } })) },
            mentionedBy: { nodes: [{ source: {} }, ...(p.mentionedBy ?? []).map((source) => ({ source: split(source) }))] },
          }
        : null;
    });
    return JSON.stringify({ data });
  };
  return { gh, loaded, searches };
}

const refs = (g: { items: { ref: string }[] }) => g.items.map((i) => i.ref).sort();

test('mentionsIn reads URLs, owner/repo#1 and #1, and skips code', () => {
  const text = [
    'Needs https://github.com/acme/web/pull/3#discussion_r1 and acme/api#4, see #5 (#6).',
    '<!-- #90 -->',
    '`#91` and ``a ` #92``',
    '```sh\n# step #93\n```',
    'color &#94; path/x/y#95 abc#96 #97a',
  ].join('\n');
  assert.deepEqual(mentionsIn(text, 'acme/app').sort(), ['acme/api/4', 'acme/app/5', 'acme/app/6', 'acme/web/3']);
  assert.deepEqual(mentionsIn('```\n#1\n```\n#2\n```\n#3', 'a/b'), ['a/b/2'], 'an unclosed fence runs to the end');
  assert.deepEqual(mentionsIn('#7 waits for x/y#7, not #8', 'a/b'), ['x/y/7', 'a/b/8'], 'a bare number repeats the PR already named');
});

test('follows mentions both ways and says where they are', async () => {
  const { gh } = github({
    'acme/app/1': { body: 'After acme/api#2. Also issue #50 and other/lib#9.', mentionedBy: ['acme/web/3'] },
    'acme/api/2': { comments: ['#4 first'], mentionedBy: ['acme/app/1'] },
    'acme/web/3': { reviews: [{ body: '', comments: ['same as https://github.com/acme/app/pull/1'] }] },
    'acme/api/4': {},
    'acme/app/99': {},
    'other/lib/9': {},
  });
  const g = await connectedPullRequests([start(1)], DEFAULT_CONFIG, gh);
  assert.deepEqual(refs(g), ['acme/api/2', 'acme/api/4', 'acme/app/1', 'acme/web/3'], 'no issues, other owners or unrelated PRs');
  const edges = g.edges.map((e) => `${e.from} > ${e.to} ${e.places}`).sort();
  assert.deepEqual(edges, ['acme/api/2 > acme/api/4 comment', 'acme/app/1 > acme/api/2 description', 'acme/web/3 > acme/app/1 review']);
});

test('connects PRs on exactly the same branch, but not on shared ones like main', async () => {
  const { gh, searches } = github({
    'acme/app/1': { branch: 'fix-login' },
    'acme/web/2': { branch: 'fix-login' },
    'acme/web/3': { branch: 'fix-login-2' },
    'acme/api/4': { branch: 'main' },
    'acme/api/5': { branch: 'main' },
  });
  const g = await connectedPullRequests([start(1), start(4, 'api')], DEFAULT_CONFIG, gh);
  assert.deepEqual(refs(g), ['acme/api/4', 'acme/app/1', 'acme/web/2']);
  assert.deepEqual(g.edges.map((e) => [e.kind, e.from, e.to]), [['branch', 'acme/app/1', 'acme/web/2']]);
  assert.equal(searches.length, 1);
});

test('stops at the chosen distance, two links by default, and measures from the nearest start', async () => {
  const { gh } = github({
    'acme/app/1': { body: '#2' },
    'acme/app/2': { body: '#3' },
    'acme/app/3': { body: '#4' },
    'acme/app/4': {},
  });
  const one = await connectedPullRequests([start(1)], DEFAULT_CONFIG, gh);
  assert.deepEqual(one.distances, { 'acme/app/1': 0, 'acme/app/2': 1, 'acme/app/3': 2 });
  const near = await connectedPullRequests([start(1)], DEFAULT_CONFIG, gh, 1);
  assert.deepEqual(near.distances, { 'acme/app/1': 0, 'acme/app/2': 1 });
  const far = await connectedPullRequests([start(1)], DEFAULT_CONFIG, gh, 3);
  assert.deepEqual(far.distances, { 'acme/app/1': 0, 'acme/app/2': 1, 'acme/app/3': 2, 'acme/app/4': 3 });
  await assert.rejects(connectedPullRequests([start(1)], DEFAULT_CONFIG, gh, 4), /depth must be 0 to 3/);
  const two = await connectedPullRequests([start(1), start(3)], DEFAULT_CONFIG, gh);
  assert.deepEqual(two.distances, { 'acme/app/1': 0, 'acme/app/3': 0, 'acme/app/2': 1, 'acme/app/4': 1 });
});

test('depth 0 loads only the given PRs, with no links', async () => {
  const { gh, loaded, searches } = github({ 'acme/app/1': { body: '#2', branch: 'x' }, 'acme/app/2': { branch: 'x' }, 'acme/app/3': {} });
  const g = await connectedPullRequests([start(1), start(3)], DEFAULT_CONFIG, gh, 0);
  assert.deepEqual(refs(g), ['acme/app/1', 'acme/app/3']);
  assert.deepEqual([g.edges, searches, loaded.sort()], [[], [], ['acme/app/1', 'acme/app/3']]);
});

test('does not follow a PR with very many links unless it is a starting one', async () => {
  const many = Array.from({ length: HUB_LINKS + 1 }, (_, i) => i + 100);
  const prs: Record<string, FakePr> = { 'acme/app/1': { body: '#2' }, 'acme/app/2': { body: many.map((n) => `#${n}`).join(' ') } };
  for (const n of many) prs[`acme/app/${n}`] = {};
  const through = await connectedPullRequests([start(1)], DEFAULT_CONFIG, github(prs).gh);
  assert.deepEqual(refs(through), ['acme/app/1', 'acme/app/2']);
  assert.deepEqual(through.hubs, [{ ref: 'acme/app/2', links: many.length }]);
  assert.equal((await connectedPullRequests([start(2)], DEFAULT_CONFIG, github(prs).gh)).items.length, many.length + 1);
});

test('loads PRs one at a time when GitHub fails on a batch', async () => {
  const { gh } = github({ 'acme/app/1': { body: '#2 #3' }, 'acme/app/2': {}, 'acme/app/3': {} }, { failBatches: true });
  assert.equal((await connectedPullRequests([start(1)], DEFAULT_CONFIG, gh)).items.length, 3);
});
