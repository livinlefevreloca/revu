import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type GhRunner, GitHubError, closePullRequest, markReadyForReview, removeReviewRequests, requestReviewers, searchReviewers } from '../src/github.ts';

const ref = { owner: 'acme', repo: 'app', number: 7 };

function recorder(answer: (args: string[], input: any) => unknown = () => ({})) {
  const calls: { args: string[]; input: any }[] = [];
  const gh: GhRunner = async (args, input) => {
    calls.push({ args, input });
    return JSON.stringify(answer(args, input));
  };
  return { gh, calls };
}

test('requests and withdraws people by login and teams by slug', async () => {
  const { gh, calls } = recorder();
  const who = [{ kind: 'user' as const, login: 'bo' }, { kind: 'team' as const, login: 'acme/infra' }];
  await requestReviewers(ref, who, gh);
  await removeReviewRequests(ref, who, gh);
  assert.deepEqual(calls.map((c) => c.args.slice(0, 4)), [
    ['api', '-X', 'POST', 'repos/acme/app/pulls/7/requested_reviewers'],
    ['api', '-X', 'DELETE', 'repos/acme/app/pulls/7/requested_reviewers'],
  ]);
  assert.deepEqual(calls[0].input, { reviewers: ['bo'], team_reviewers: ['infra'] });
});

test('refuses a team from another organization', async () => {
  const { gh, calls } = recorder();
  await assert.rejects(requestReviewers(ref, [{ kind: 'team', login: 'other/infra' }], gh), GitHubError);
  assert.equal(calls.length, 0);
});

test('search finds people in the repo and teams in the organization, and copes without teams', async () => {
  const { gh } = recorder((_args, input) =>
    input.query.includes('assignableUsers')
      ? { data: { repository: { assignableUsers: { nodes: [{ login: 'bo', name: 'Bo Diaz' }] } } } }
      : { data: { organization: { teams: { nodes: [{ slug: 'infra', name: 'Infra' }] } } } },
  );
  assert.deepEqual(await searchReviewers(ref, 'b', gh), [
    { kind: 'user', login: 'bo', name: 'Bo Diaz' },
    { kind: 'team', login: 'acme/infra', name: 'Infra' },
  ]);
  const personal: GhRunner = async (_args, input: any) => {
    if (!input.query.includes('assignableUsers')) throw new GitHubError('Could not resolve to an Organization');
    return JSON.stringify({ data: { repository: { assignableUsers: { nodes: [] } } } });
  };
  assert.deepEqual(await searchReviewers(ref, 'b', personal), []);
});

test('closes and marks ready by the node id of the PR, never merging', async () => {
  const { gh, calls } = recorder((_args, input) =>
    input.query.includes('pullRequest(number') ? { data: { repository: { pullRequest: { id: 'PR_kw1', headRefOid: 'abc' } } } } : { data: {} },
  );
  await closePullRequest(ref, gh);
  await markReadyForReview(ref, gh);
  const mutations = calls.map((c) => c.input.query).filter((q: string) => q.startsWith('mutation'));
  assert.equal(mutations.length, 2);
  assert.match(mutations[0], /closePullRequest/);
  assert.match(mutations[1], /markPullRequestReadyForReview/);
  assert.ok(calls.every((c) => !/merge/i.test(c.input?.query ?? '')));
  assert.deepEqual(calls.filter((c) => c.input.query.startsWith('mutation')).map((c) => c.input.variables.input), [{ pullRequestId: 'PR_kw1' }, { pullRequestId: 'PR_kw1' }]);
});
