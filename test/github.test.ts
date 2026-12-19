import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_CONFIG, loadConfig, setAllPrRepo } from '../src/config.ts';
import {
  type GhRunner,
  botCheck,
  filesFromApi,
  ghErrorMessage,
  lastActivity,
  listPullRequests,
  parsePrRef,
  postSingleComment,
  splitSuggestion,
  submitPrReview,
  summarizePr,
  tagsFor,
  toThread,
  withSuggestion,
} from '../src/github.ts';

function prNode(overrides: Record<string, unknown> = {}) {
  return {
    number: 7,
    title: 'Fix it',
    url: 'https://github.com/acme/app/pull/7',
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-11-01T10:00:00Z',
    updatedAt: '2026-11-05T10:00:00Z',
    headRefName: 'fix',
    baseRefName: 'main',
    additions: 3,
    deletions: 1,
    totalCommentsCount: 2,
    author: { login: 'me' },
    repository: { nameWithOwner: 'acme/app' },
    reviewDecision: null,
    reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'bo' } }, { requestedReviewer: { __typename: 'Team', slug: 'infra', organization: { login: 'acme' } } }] },
    assignees: { nodes: [] },
    latestReviews: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] },
    timelineItems: { nodes: [] },
    ...overrides,
  };
}

/** A fake gh that answers each call from a queue and records what it was asked. */
function fakeGh(responses: unknown[]): GhRunner & { calls: { args: string[]; input: any }[] } {
  const calls: { args: string[]; input: any }[] = [];
  const gh = (async (args: string[], input?: unknown) => {
    calls.push({ args, input });
    const next = responses.shift();
    if (next === undefined) throw new Error(`unexpected gh call: ${args.join(' ')}`);
    return JSON.stringify(next);
  }) as GhRunner & { calls: typeof calls };
  gh.calls = calls;
  return gh;
}

test('parsePrRef accepts slash, hash and URL forms', () => {
  const want = { owner: 'acme', repo: 'my.app', number: 12 };
  assert.deepEqual(parsePrRef('acme/my.app/12'), want);
  assert.deepEqual(parsePrRef('acme/my.app#12'), want);
  assert.deepEqual(parsePrRef('https://github.com/acme/my.app/pull/12'), want);
  assert.throws(() => parsePrRef('acme/12'), /not a pull request/);
});

test('summarizePr reads requests, teams, checks and falls back to the opener for activity', () => {
  const p = summarizePr(prNode());
  assert.equal(p.ref, 'acme/app/7');
  assert.deepEqual(p.requested, ['bo', 'acme/infra']);
  assert.equal(p.checks, 'failure');
  assert.equal(p.review, 'none');
  assert.deepEqual(p.lastActivity, { at: '2026-11-01T10:00:00Z', actor: 'me', what: 'opened' });
});

test('review state uses latest reviews when GitHub has no review decision', () => {
  const approved = summarizePr(prNode({ latestReviews: { nodes: [{ state: 'APPROVED', author: { login: 'bo' } }, { state: 'COMMENTED', author: { login: 'cy' } }] } }));
  assert.equal(approved.review, 'approved');
  assert.deepEqual(approved.approvers, ['bo']);

  const blocked = summarizePr(
    prNode({ latestReviews: { nodes: [{ state: 'APPROVED', author: { login: 'bo' } }, { state: 'CHANGES_REQUESTED', author: { login: 'cy' } }] } }),
  );
  assert.equal(blocked.review, 'changes_requested', 'a change request outweighs an approval');

  const required = summarizePr(prNode({ reviewDecision: 'REVIEW_REQUIRED', latestReviews: { nodes: [{ state: 'APPROVED', author: { login: 'bo' } }] } }));
  assert.equal(required.review, 'review_required', 'branch protection wants more approvals');
  assert.equal(summarizePr(prNode({ latestReviews: { nodes: [{ state: 'COMMENTED', author: { login: 'cy' } }] } })).review, 'commented');
});

test('lastActivity picks the newest item, not the last one', () => {
  const a = lastActivity(
    [
      { __typename: 'IssueComment', createdAt: '2026-11-03T00:00:00Z', author: { login: 'bo' } },
      // A rebased commit sits late in the timeline with an older commit date.
      { __typename: 'PullRequestCommit', commit: { committedDate: '2026-11-02T00:00:00Z', author: { name: 'Me', user: { login: 'me' } } } },
      { __typename: 'PullRequestReview', state: 'APPROVED', submittedAt: null, createdAt: '2026-11-01T00:00:00Z', author: { login: 'cy' } },
    ],
    '2026-10-01T00:00:00Z',
    'me',
  );
  assert.deepEqual(a, { at: '2026-11-03T00:00:00Z', actor: 'bo', what: 'commented' });
});

test('the review list leaves code-gen PRs out of the search and counts them', async () => {
  const calls: any[] = [];
  const gh: GhRunner = async (_args, input: any) => {
    calls.push(input);
    if (input.query.includes('search(')) {
      const filtered = input.variables.q.includes('-author:');
      const from = input.variables.after ? 100 : 0;
      const count = filtered ? Math.min(input.variables.first, 120 - from) : 1;
      return JSON.stringify({
        data: {
          viewer: { login: 'me' },
          search: {
            issueCount: filtered ? 120 : 900,
            pageInfo: { hasNextPage: filtered && from === 0, endCursor: 'c100' },
            nodes: Array.from({ length: count }, (_, i) => ({ id: `PR_${from + i}` })),
          },
        },
      });
    }
    return JSON.stringify({
      data: {
        nodes: input.variables.ids.map((id: string) => {
          const n = Number(id.slice(3));
          // One PR from a GitHub App, which a search cannot exclude by name.
          return prNode({ number: n + 1, author: n === 5 ? { __typename: 'Bot', login: 'dependabot' } : { __typename: 'User', login: 'bo' }, files: { nodes: [] } });
        }),
      },
    });
  };
  const list = await listPullRequests('review', DEFAULT_CONFIG, gh);
  const searches = calls.filter((c) => c.query.includes('search('));
  assert.match(searches[0].variables.q, /review-requested:@me .*-author:devops-albert-cicd -author:devops-albert -author:albert-atlantisbot sort:updated-desc/);
  assert.equal(list.items.length, 119);
  assert.equal(list.total, 119);
  assert.equal(list.partial, false);
  assert.equal(list.codegen!.count, 900 - 120 + 1);
  assert.match(decodeURIComponent(list.codegen!.url), /author:devops-albert-cicd author:devops-albert author:albert-atlantisbot/);
  const details = calls.filter((c) => c.variables.ids);
  assert.equal(details.length, 8, '120 ids in batches of 15');
  assert.equal(details[0].variables.files, true, 'the review list loads changed files');
  assert.deepEqual(list.items.slice(0, 2).map((p) => p.number), [1, 2], 'search order is kept');
});

test('repos switched to all PRs add their other open PRs, marked untagged, without duplicates', async () => {
  const searches: string[] = [];
  const gh: GhRunner = async (_args, input: any) => {
    if (input.query.includes('search(')) {
      const q: string = input.variables.q;
      searches.push(q);
      // Requested: PR_1 and PR_2, with no code-gen PRs. The repo search finds PR_2 again plus PR_3.
      const ids = q.includes('repo:') ? ['PR_2', 'PR_3'] : ['PR_1', 'PR_2'];
      return JSON.stringify({
        data: { viewer: { login: 'me' }, search: { issueCount: ids.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: ids.map((id) => ({ id })) } },
      });
    }
    return JSON.stringify({
      data: { nodes: input.variables.ids.map((id: string) => prNode({ number: Number(id.slice(3)), author: { __typename: 'User', login: 'bo' }, files: { nodes: [] } })) },
    });
  };
  const config = { ...DEFAULT_CONFIG, allPrRepos: ['acme/app', 'acme/web'] };
  const list = await listPullRequests('review', config, gh);
  const repoSearch = searches.find((q) => q.includes('repo:'))!;
  assert.match(repoSearch, /^is:pr is:open archived:false -author:@me repo:acme\/app repo:acme\/web -author:devops-albert-cicd .*sort:updated-desc$/);
  assert.deepEqual(list.items.map((p) => [p.number, p.untagged]), [[1, false], [2, false], [3, true]]);
  assert.equal(list.total, 3);
  assert.deepEqual(list.allPrRepos, ['acme/app', 'acme/web']);
  assert.equal(list.codegen!.count, 0, 'the repo search does not change the code-gen count');

  searches.length = 0;
  await listPullRequests('review', DEFAULT_CONFIG, gh);
  assert.ok(!searches.some((q) => q.includes('repo:')), 'no repo search when no repo is switched on');
});

test('a limit caps each search and keeps the newest PRs of both', async () => {
  const searches: { q: string; first: number }[] = [];
  const updated: Record<string, string> = { PR_1: '2026-11-05', PR_2: '2026-11-01', PR_3: '2026-11-03' };
  const gh: GhRunner = async (_args, input: any) => {
    if (input.query.includes('search(')) {
      const { q, first } = input.variables;
      searches.push({ q, first });
      // Requested: PR_1, PR_2 of 30. The repo search: PR_3, PR_2 of 40.
      const [ids, total] = q.includes('repo:') ? [['PR_3', 'PR_2'], 40] : [['PR_1', 'PR_2'], 30];
      return JSON.stringify({
        data: { viewer: { login: 'me' }, search: { issueCount: total, pageInfo: { hasNextPage: true, endCursor: 'c' }, nodes: ids.slice(0, first).map((id) => ({ id })) } },
      });
    }
    return JSON.stringify({
      data: { nodes: input.variables.ids.map((id: string) => prNode({ number: Number(id.slice(3)), updatedAt: `${updated[id]}T00:00:00Z`, author: { __typename: 'User', login: 'bo' }, files: { nodes: [] } })) },
    });
  };
  const list = await listPullRequests('review', { ...DEFAULT_CONFIG, allPrRepos: ['acme/app'] }, gh, 2);
  assert.deepEqual(searches.filter((s) => !s.q.endsWith('archived:false')).map((s) => s.first), [2, 2], 'each search asks for at most the limit');
  assert.deepEqual(list.items.map((p) => [p.number, p.untagged]), [[1, false], [3, true]], 'the newest two of PR_1, PR_2, PR_3');
  // 30 requested, plus 40 in the repo less the one overlap seen (PR_2).
  assert.equal(list.total, 69);
  assert.equal(list.partial, true);
});

test('a batch GitHub fails on is loaded again in smaller ones, in the same order', async () => {
  const sizes: number[] = [];
  const gh: GhRunner = async (_args, input: any) => {
    if (input.query.includes('search(')) {
      const nodes = Array.from({ length: 20 }, (_, i) => ({ id: `PR_${i + 1}` }));
      return JSON.stringify({ data: { viewer: { login: 'me' }, search: { issueCount: 20, pageInfo: { hasNextPage: false, endCursor: null }, nodes } } });
    }
    const { ids } = input.variables;
    sizes.push(ids.length);
    if (ids.length > 5) throw new Error('gh: HTTP 502');
    return JSON.stringify({ data: { nodes: ids.map((id: string) => prNode({ number: Number(id.slice(3)) })) } });
  };
  const list = await listPullRequests('authored', DEFAULT_CONFIG, gh);
  assert.deepEqual(list.items.map((p) => p.number), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.deepEqual(sizes.sort((a, b) => a - b), [5, 5, 5, 5, 15]);
});

test('the authored list loads no files and keeps bot-authored PRs', async () => {
  const gh: GhRunner = async (_args, input: any) =>
    JSON.stringify(
      input.query.includes('search(')
        ? { data: { viewer: { login: 'me' }, search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: 'PR_1' }] } } }
        : { data: { nodes: [prNode({ author: { __typename: 'User', login: 'devops-albert' } })] } },
    );
  const list = await listPullRequests('authored', DEFAULT_CONFIG, gh);
  assert.equal(list.items.length, 1);
  assert.equal(list.codegen, null);
  assert.deepEqual(list.items[0].tags, []);
});

test('bots are not activity: configured logins, [bot] accounts and GitHub Apps', () => {
  const isBot = botCheck(DEFAULT_CONFIG);
  const a = lastActivity(
    [
      { __typename: 'IssueComment', createdAt: '2026-11-02T00:00:00Z', author: { __typename: 'User', login: 'bo' } },
      { __typename: 'IssueComment', createdAt: '2026-11-03T00:00:00Z', author: { __typename: 'User', login: 'devops-albert-cicd' } },
      { __typename: 'PullRequestReview', state: 'COMMENTED', submittedAt: '2026-11-04T00:00:00Z', author: { __typename: 'Bot', login: 'github-actions' } },
      { __typename: 'IssueComment', createdAt: '2026-11-05T00:00:00Z', author: { __typename: 'User', login: 'renovate[bot]' } },
      { __typename: 'PullRequestCommit', commit: { committedDate: '2026-11-06T00:00:00Z', author: { name: 'Devops Albert Bot', user: null } } },
    ],
    '2026-10-01T00:00:00Z',
    'me',
    isBot,
  );
  assert.deepEqual(a, { at: '2026-11-02T00:00:00Z', actor: 'bo', what: 'commented' });
  assert.equal(isBot('Devops-Albert'), true, 'case-insensitive');
});

test('tags: Django migrations, replication paths, replication repos by people, the replication team', () => {
  const tag = (p: Partial<Parameters<typeof tagsFor>[0]>) =>
    tagsFor({ repo: 'meetalbert/albert-main', authorIsBot: false, files: [], requested: [], ...p }, DEFAULT_CONFIG);
  assert.deepEqual(tag({ files: ['lending/loans/migrations/0042_add_rate.py'] }), ['migration']);
  assert.deepEqual(tag({ files: ['lending/loans/migrations/__init__.py', 'replication/redshift_migrations/pr-1.json'] }), ['replication']);
  assert.deepEqual(tag({ files: ['albert_common/albert_pgreplicator/backfill/transform.py'] }), ['replication']);
  assert.deepEqual(tag({ repo: 'meetalbert/looker', files: ['views/x.lkml'] }), ['replication']);
  assert.deepEqual(tag({ repo: 'meetalbert/looker', authorIsBot: true }), [], 'code-gen Looker changes are not replication work');
  assert.deepEqual(tag({ requested: ['meetalbert/codeowners-replication'] }), ['replication']);
  assert.deepEqual(tag({ files: ['app/migrations/0001_initial.py', 'replication/trading_tablemasks.py'] }), ['migration', 'replication']);
});

test('summarizePr says whether the viewer was asked by name or through a team', () => {
  const ctx = { viewer: 'bo', isBot: botCheck(DEFAULT_CONFIG), config: DEFAULT_CONFIG };
  assert.equal(summarizePr(prNode(), ctx).requestedViewer, 'direct');
  assert.equal(summarizePr(prNode(), { ...ctx, viewer: 'zed' }).requestedViewer, 'team');
});

test('filesFromApi parses patches and marks patchless changes binary', () => {
  const files = filesFromApi([
    { filename: 'b.py', status: 'modified', changes: 2, patch: '@@ -1,2 +1,2 @@\n a\n-b\n+B' },
    { filename: 'a.png', status: 'added', changes: 1 },
    { filename: 'c.py', status: 'renamed', previous_filename: 'old.py', changes: 0 },
  ]);
  assert.deepEqual(files.map((f) => [f.path, f.status, f.binary]), [
    ['a.png', 'added', true],
    ['b.py', 'modified', false],
    ['c.py', 'renamed', false],
  ]);
  assert.deepEqual(files[1].hunks[0].lines.map((l) => [l.kind, l.oldLine, l.newLine]), [
    ['context', 1, 1],
    ['del', 2, null],
    ['add', null, 2],
  ]);
  assert.equal(files[2].oldPath, 'old.py');
});

test('suggestion blocks round-trip, including an empty suggestion that deletes the line', () => {
  assert.deepEqual(splitSuggestion(withSuggestion('Use B', 'B\nB2')), { body: 'Use B', suggestion: 'B\nB2' });
  assert.deepEqual(splitSuggestion(withSuggestion('Drop it', '')), { body: 'Drop it', suggestion: '' });
  assert.deepEqual(splitSuggestion('plain ```code```'), { body: 'plain ```code```', suggestion: null });
  assert.equal(withSuggestion('x', null), 'x');
});

test('toThread maps a GitHub thread onto the review UI shape', () => {
  const t = toThread({
    id: 'PRRT_1',
    isResolved: false,
    isOutdated: false,
    path: 'b.py',
    line: 2,
    originalLine: 2,
    diffSide: 'LEFT',
    viewerCanResolve: true,
    viewerCanUnresolve: false,
    viewerCanReply: true,
    resolvedBy: null,
    comments: {
      nodes: [
        { id: 'C1', body: 'why?\n\n```suggestion\nB\n```', createdAt: '2026-11-01T00:00:00Z', state: 'PENDING', diffHunk: '@@ -1,2 +1,2 @@\n a\n-b', author: { __typename: 'User', login: 'bo' }, pullRequestReview: { id: 'R1' } },
        { id: 'C2', body: 'ok', createdAt: '2026-11-02T00:00:00Z', state: 'SUBMITTED', diffHunk: '', author: { __typename: 'Bot', login: 'ci' }, pullRequestReview: { id: 'R2' } },
      ],
    },
  })!;
  assert.equal(t.anchor.side, 'old');
  assert.equal(t.anchor.text, 'b');
  assert.deepEqual(t.location, { line: 2, outdated: false });
  assert.equal(t.pending, true);
  assert.equal(t.reviewId, 'R1');
  assert.deepEqual(t.messages[0], { id: 'C1', author: 'bo', authorKind: 'human', body: 'why?', suggestion: 'B', at: '2026-11-01T00:00:00Z' });
  assert.equal(t.messages[1].authorKind, 'agent');
  assert.equal(t.updatedAt, '2026-11-02T00:00:00Z');
});

test('a single comment posts a COMMENT review holding one thread on the right side', async () => {
  const gh = fakeGh([{ data: { repository: { pullRequest: { id: 'PR_1', headRefOid: 'abc' } } } }, { data: { addPullRequestReview: { pullRequestReview: { id: 'R' } } } }]);
  await postSingleComment(parsePrRef('acme/app/7'), { file: 'b.py', line: 3, side: 'old', body: 'hm', suggestion: 'x' }, gh);
  const input = gh.calls[1].input.variables.input;
  assert.equal(input.event, 'COMMENT');
  assert.equal(input.commitOID, 'abc');
  assert.deepEqual(input.threads, [{ path: 'b.py', line: 3, side: 'LEFT', body: 'hm\n\n```suggestion\nx\n```' }]);
});

test('submitting with a pending review submits it; without one posts a verdict review', async () => {
  const withPending = fakeGh([{ data: { submitPullRequestReview: { pullRequestReview: { id: 'R' } } } }]);
  await submitPrReview(parsePrRef('acme/app/7'), 'R', 'request_changes', ' fix ', withPending);
  assert.deepEqual(withPending.calls[0].input.variables.input, { pullRequestReviewId: 'R', event: 'REQUEST_CHANGES', body: 'fix' });

  const bare = fakeGh([{ data: { repository: { pullRequest: { id: 'PR_1', headRefOid: 'abc' } } } }, { data: { addPullRequestReview: { pullRequestReview: { id: 'R' } } } }]);
  await submitPrReview(parsePrRef('acme/app/7'), null, 'approve', '', bare);
  assert.equal(bare.calls[1].input.variables.input.event, 'APPROVE');

  await assert.rejects(submitPrReview(parsePrRef('acme/app/7'), null, 'comment', '', fakeGh([])), /needs a summary/);
});

test('GraphQL errors surface as GitHub messages', async () => {
  const gh = fakeGh([{ errors: [{ message: 'Can not approve your own pull request' }] }]);
  await assert.rejects(submitPrReview(parsePrRef('acme/app/7'), 'R', 'approve', '', gh), /Can not approve your own pull request/);
  assert.equal(ghErrorMessage('{"message":"Not Found"}', 'gh: Not Found (HTTP 404)'), 'Not Found');
  assert.equal(ghErrorMessage('', 'gh: auth required\nmore'), 'gh: auth required');
});

test('config merges a user file over the defaults and rejects bad regexes', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'revu-config-'));
  assert.deepEqual(await loadConfig(join(dir, 'missing.json')), DEFAULT_CONFIG);
  writeFileSync(join(dir, 'c.json'), JSON.stringify({ bots: ['x'] }));
  const c = await loadConfig(join(dir, 'c.json'));
  assert.deepEqual(c.bots, ['x']);
  assert.deepEqual(c.migrationPaths, DEFAULT_CONFIG.migrationPaths);
  writeFileSync(join(dir, 'bad.json'), JSON.stringify({ migrationPaths: ['('] }));
  await assert.rejects(loadConfig(join(dir, 'bad.json')), /invalid regex/);
});

test('setAllPrRepo adds and removes a repo and keeps the rest of the file', async () => {
  const { mkdtempSync, readFileSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'revu-config-'));
  const file = join(dir, 'nested', 'c.json');
  assert.deepEqual(await setAllPrRepo('acme/web', true, file), ['acme/web'], 'creates the file when missing');
  writeFileSync(file, JSON.stringify({ bots: ['x'], allPrRepos: ['acme/web'] }));
  assert.deepEqual(await setAllPrRepo('acme/app', true, file), ['acme/app', 'acme/web']);
  assert.deepEqual(await setAllPrRepo('acme/app', true, file), ['acme/app', 'acme/web'], 'adding twice keeps one');
  assert.deepEqual(await setAllPrRepo('acme/web', false, file), ['acme/app']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { bots: ['x'], allPrRepos: ['acme/app'] });
  assert.deepEqual((await loadConfig(file)).allPrRepos, ['acme/app']);
  await assert.rejects(setAllPrRepo('not a repo', true, file), /owner\/name/);
});
