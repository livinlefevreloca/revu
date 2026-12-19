import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { GhRunner } from '../src/github.ts';
import { PrSearch } from '../src/search.ts';

const bo = { __typename: 'User', login: 'bo', name: 'Bo Diaz' };

function node(overrides: Record<string, unknown> = {}) {
  const none = { nodes: [] };
  return { body: '', author: bo, labels: none, milestone: null, assignees: none, reviewRequests: none, closingIssuesReferences: none, files: none, commits: none, comments: none, reviews: none, ...overrides };
}

/** A fake GitHub that counts how often each PR is loaded. */
function github(prs: Record<string, unknown>) {
  const loads: string[] = [];
  const state = { down: false };
  const gh: GhRunner = async (_args, input: any) => {
    if (state.down) throw new Error('down');
    const data: Record<string, unknown> = { viewer: { login: 'me' } };
    (Object.values(input.variables) as string[]).forEach((url, i) => {
      const ref = url.replace('https://github.com/', '').replace('/pull/', '/');
      loads.push(ref);
      data[`p${i}`] = prs[ref] ?? null;
    });
    return JSON.stringify({ data });
  };
  return { gh, loads, state };
}

const v = (n: number, updatedAt = 't1') => ({ ref: `acme/app/${n}`, updatedAt });

test('finds terms in every kind of text and says where', async () => {
  const { gh } = github({
    'acme/app/1': node({
      body: 'Adds the\n\nwidget <!-- fill in the secret template -->',
      labels: { nodes: [{ name: 'urgent' }] },
      milestone: { title: 'Q4' },
      assignees: { nodes: [{ login: 'cy', name: 'Cy Young' }] },
      reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'Team', slug: 'infra', name: 'Infra crew' } }, { requestedReviewer: null }] },
      closingIssuesReferences: { nodes: [{ number: 9, title: 'Crash on boot' }] },
      files: { nodes: [{ path: 'src/Login.tsx' }] },
      commits: { nodes: [{ commit: { message: 'Tidy imports', author: { name: 'Dee' } } }] },
      comments: { nodes: [{ body: 'Ship it on Friday', author: null }] },
      reviews: { nodes: [{ body: 'Looks fine', author: bo, comments: { nodes: [{ body: 'rename this' }] } }] },
    }),
  });
  const search = new PrSearch(gh);
  const where = async (term: string) => (await search.search([v(1)], [term]))['acme/app/1']?.[0].where;
  const expected = {
    'the widget': 'description',
    URGENT: 'label',
    q4: 'milestone',
    friday: 'comment by ghost',
    'looks fine': 'review by bo',
    rename: 'review comment by bo',
    'crash on': 'linked issue',
    'login.tsx': 'changed file',
    tidy: 'commit',
    dee: 'commit author',
    'bo diaz': 'author',
    young: 'assignee',
    crew: 'requested reviewer',
    'secret template': undefined,
  };
  for (const [term, place] of Object.entries(expected)) assert.equal(await where(term), place, term);
});

test('reports each term and cuts a snippet around it', async () => {
  const { gh } = github({ 'acme/app/1': node({ body: `${'a '.repeat(100)}needle ${'b '.repeat(100)}` }), 'acme/app/2': node() });
  const hits = await new PrSearch(gh).search([v(1), v(2), v(3)], ['nothing', 'needle']);
  assert.deepEqual(Object.keys(hits), ['acme/app/1']);
  assert.equal(hits['acme/app/1'][0].term, 1);
  assert.match(hits['acme/app/1'][0].snippet, /^….* needle .*…$/);
  assert.ok(hits['acme/app/1'][0].snippet.length < 160);
});

test('loads a PR again only when it changed', async () => {
  const { gh, loads } = github({ 'acme/app/1': node(), 'acme/app/2': node() });
  const search = new PrSearch(gh);
  await Promise.all([search.index([v(1), v(2)]), search.search([v(1)], ['x'])]);
  await search.index([v(1, 't2'), v(2)]);
  assert.deepEqual(loads.sort(), ['acme/app/1', 'acme/app/1', 'acme/app/2']);
});

test('tries again after a failed load', async () => {
  const { gh, state } = github({ 'acme/app/1': node({ body: 'hello' }) });
  const search = new PrSearch(gh);
  state.down = true;
  await assert.rejects(search.search([v(1)], ['hello']), /down/);
  state.down = false;
  assert.equal((await search.search([v(1)], ['hello']))['acme/app/1'].length, 1);
});
