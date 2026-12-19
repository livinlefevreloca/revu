import { spawn } from 'node:child_process';

import type { Side } from './anchor.ts';
import { DEFAULT_CONFIG, type RevuConfig } from './config.ts';
import { type FileDiff, parseUnifiedDiff } from './git.ts';
import type { ActorKind, Message, Review, Status, ThreadView, Verdict } from './store.ts';

/**
 * GitHub pull requests through the `gh` CLI, so revu reuses the user's existing
 * login and never stores a token. Everything here maps GitHub's shapes onto the
 * ones the local review UI already renders (FileDiff, ThreadView, Review).
 */

/** Thrown when gh fails or GitHub rejects a request; the message is GitHub's own. */
export class GitHubError extends Error {}

/** Runs gh with the given args and optional JSON on stdin, resolving to stdout. Swappable in tests. */
export type GhRunner = (args: string[], input?: unknown) => Promise<string>;

export const runGh: GhRunner = (args, input) =>
  new Promise((resolve, reject) => {
    const child = spawn('gh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    child.on('error', (e: NodeJS.ErrnoException) =>
      reject(new GitHubError(e.code === 'ENOENT' ? 'The GitHub CLI (gh) is not installed. Install it and run `gh auth login`.' : e.message)),
    );
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new GitHubError(ghErrorMessage(out, err)))));
    child.stdin.end(input === undefined ? '' : JSON.stringify(input));
  });

/** GitHub's error text from a failed gh call: the API's JSON message when there is one, else gh's stderr. */
export function ghErrorMessage(stdout: string, stderr: string): string {
  try {
    const json = JSON.parse(stdout);
    if (Array.isArray(json.errors) && json.errors.length) return json.errors.map((e: { message: string }) => e.message).join('; ');
    if (typeof json.message === 'string') return json.message;
  } catch {
    // Not JSON; fall through to stderr.
  }
  return stderr.trim().split('\n')[0] || 'gh failed';
}

export async function graphql<T>(gh: GhRunner, query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const json = JSON.parse(await gh(['api', 'graphql', '--input', '-'], { query, variables }));
  if (json.errors?.length) throw new GitHubError(json.errors.map((e: { message: string }) => e.message).join('; '));
  return json.data as T;
}

// ---------- PR references ----------

export interface PrRef {
  owner: string;
  repo: string;
  number: number;
}

/** Accepts "owner/repo/123", "owner/repo#123" or a github.com pull URL. */
export function parsePrRef(s: string): PrRef {
  const m = /^(?:https:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+)(?:\/pull\/|\/|#)(\d+)\/?$/.exec(s.trim());
  if (!m) throw new GitHubError(`not a pull request reference: ${s}`);
  return { owner: m[1], repo: m[2], number: Number(m[3]) };
}

export const refString = (r: PrRef): string => `${r.owner}/${r.repo}/${r.number}`;

// ---------- the dashboard list ----------

export type PrListKind = 'authored' | 'review';

export type ReviewState = 'approved' | 'changes_requested' | 'review_required' | 'commented' | 'none';
export type ChecksState = 'success' | 'failure' | 'pending' | null;
/** What a review-list PR touches, from its changed files and who was asked to review it. */
export type PrTag = 'migration' | 'replication';

export interface Activity {
  at: string;
  actor: string | null;
  /** What happened, as a verb phrase: "commented", "pushed a commit". */
  what: string;
}

export interface PrSummary {
  ref: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string | null;
  authorIsBot: boolean;
  /** OPEN, CLOSED or MERGED. The lists only hold open PRs; connected PRs can be any. */
  state: string;
  isDraft: boolean;
  createdAt: string;
  updatedAt: string;
  headRefName: string;
  baseRefName: string;
  additions: number;
  deletions: number;
  comments: number;
  review: ReviewState;
  approvers: string[];
  changesRequestedBy: string[];
  /** Everyone with a submitted review, latest state per person. */
  reviewers: { login: string; state: string }[];
  /** Reviewers asked for and still pending: logins, or org/team for teams. */
  requested: string[];
  assignees: string[];
  checks: ChecksState;
  /** The newest thing a person (not a bot) did to the PR. */
  lastActivity: Activity;
  /** How the viewer was asked to review: by name, only through a team, or not at all. */
  requestedViewer: 'direct' | 'team' | null;
  /** Review list only: in the list because its repo shows all PRs, not because the viewer was asked. */
  untagged: boolean;
  /** GitHub says the PR cannot merge cleanly into its base. False while GitHub is still computing it. */
  conflicts: boolean;
  /** Filled for the review list only; the authored list does not load changed files. */
  tags: PrTag[];
}

const LIST_SEARCHES: Record<PrListKind, string> = {
  authored: 'is:pr is:open author:@me archived:false',
  // Includes requests to the viewer's teams, so team-routed PRs (e.g. codeowners-replication) show too.
  review: 'is:pr is:open review-requested:@me archived:false',
};
// GitHub search stops at 1000 results.
const LIST_MAX = 1000;
// GitHub spends about a quarter second per PR on the detail fields, and a page
// of 50 can run into its gateway timeout. So the search returns only ids, and the
// details load in small batches side by side.
const SEARCH_PAGE = 100;
const DETAIL_BATCH = 15;
const DETAIL_CONCURRENCY = 6;

const TIMELINE_TYPES = [
  'ISSUE_COMMENT',
  'PULL_REQUEST_REVIEW',
  'PULL_REQUEST_COMMIT',
  'HEAD_REF_FORCE_PUSHED_EVENT',
  'REVIEW_REQUESTED_EVENT',
  'READY_FOR_REVIEW_EVENT',
  'CONVERT_TO_DRAFT_EVENT',
];

const SEARCH_QUERY = `
query($q: String!, $first: Int!, $after: String) {
  viewer { login }
  search(query: $q, type: ISSUE, first: $first, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { id } }
  }
}`;

/** What summarizePr reads, apart from the changed files. */
export const PR_FIELDS = `
  number title url state isDraft createdAt updatedAt headRefName baseRefName additions deletions totalCommentsCount mergeable
  author { __typename login }
  repository { nameWithOwner }
  reviewDecision
  reviewRequests(first: 20) { nodes { requestedReviewer { __typename
    ... on User { login } ... on Team { slug organization { login } } ... on Bot { login } ... on Mannequin { login } } } }
  assignees(first: 10) { nodes { login } }
  latestReviews(first: 20) { nodes { state author { login } } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  timelineItems(last: 10, itemTypes: [${TIMELINE_TYPES.join(', ')}]) { nodes { __typename
    ... on IssueComment { createdAt author { __typename login } }
    ... on PullRequestReview { submittedAt createdAt state author { __typename login } }
    ... on PullRequestCommit { commit { committedDate author { name user { login } } } }
    ... on HeadRefForcePushedEvent { createdAt actor { __typename login } }
    ... on ReviewRequestedEvent { createdAt actor { __typename login } }
    ... on ReadyForReviewEvent { createdAt actor { __typename login } }
    ... on ConvertToDraftEvent { createdAt actor { __typename login } } } }`;

const DETAILS_QUERY = `
query($ids: [ID!]!, $files: Boolean!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      files(first: 100) @include(if: $files) { nodes { path } }
      ${PR_FIELDS}
    }
  }
}`;

export interface PrList {
  viewer: string;
  kind: PrListKind;
  /** How many PRs match on GitHub; more than items.length when the list was capped. */
  total: number;
  items: PrSummary[];
  /** Stopped at the limit, with more PRs to load. */
  partial: boolean;
  /** Review list only: code-gen PRs (opened by a bot) left out, and a GitHub search showing them. */
  codegen: { count: number; url: string } | null;
  /** Review list only: repos whose every open PR is listed (config.allPrRepos). */
  allPrRepos: string[];
  fetchedAt: string;
}

/**
 * The open PRs of one dashboard list, most recently updated first. `limit` caps how many load,
 * for a quick first page; the list is then marked partial. `total` says how many there are.
 */
export async function listPullRequests(
  kind: PrListKind,
  config: RevuConfig = DEFAULT_CONFIG,
  gh: GhRunner = runGh,
  limit = LIST_MAX,
): Promise<PrList> {
  const max = Math.min(limit, LIST_MAX);
  const isBot = botCheck(config);
  const reviewing = kind === 'review';
  // Code-gen bots open hundreds of PRs that request review; leaving them out of the
  // search keeps the list to what a person wrote. Their count comes from a second search.
  const excludeBots = reviewing ? config.bots.map((b) => ` -author:${b}`).join('') : '';
  // Repos switched to "all PRs" add every open PR there; the viewer's own stay on the authored list.
  // Several repo: qualifiers in one search match any of them.
  const allRepos = reviewing ? config.allPrRepos : [];
  const repoQuery = allRepos.length
    ? `is:pr is:open archived:false -author:@me ${allRepos.map((r) => `repo:${r}`).join(' ')}${excludeBots} sort:updated-desc`
    : null;
  const [found, everything, inRepos] = await Promise.all([
    searchIds(gh, `${LIST_SEARCHES[kind]}${excludeBots} sort:updated-desc`, max),
    reviewing ? searchIds(gh, LIST_SEARCHES[kind], 1) : null,
    repoQuery ? searchIds(gh, repoQuery, max) : null,
  ]);
  const asked = new Set(found.ids);
  const extra = (inRepos?.ids ?? []).filter((id) => !asked.has(id));
  const ids = [...found.ids, ...extra];

  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += DETAIL_BATCH) batches.push(ids.slice(i, i + DETAIL_BATCH));
  const load = async (batch: string[]): Promise<any[]> => (await graphql<any>(gh, DETAILS_QUERY, { ids: batch, files: reviewing })).nodes;
  const nodes = (
    await mapLimit(batches, DETAIL_CONCURRENCY, async (batch) => {
      try {
        return await load(batch);
      } catch {
        // GitHub answers some batches with a 502 or a timeout; smaller ones get through, and one bad batch must not lose the list.
        const third = Math.ceil(batch.length / 3);
        const parts = [batch.slice(0, third), batch.slice(third, 2 * third), batch.slice(2 * third)].filter((p) => p.length);
        return (await mapLimit(parts, 1, load)).flat();
      }
    })
  ).flat();
  const ctx = { viewer: found.viewer, isBot, config };
  // Batches keep id order, so everything past the requested PRs came from the repo search.
  const all = nodes.map((n: any, i) => n?.number && { ...summarizePr(n, ctx), untagged: i >= found.ids.length }).filter(Boolean) as PrSummary[];
  if (!reviewing) {
    return { viewer: found.viewer, kind, total: found.total, partial: limit < LIST_MAX && all.length < found.total, items: all, codegen: null, allPrRepos: [], fetchedAt: new Date().toISOString() };
  }

  // GitHub App accounts (dependabot and the like) cannot be named in a search, so they are dropped here.
  const people = all.filter((p) => !p.authorIsBot);
  const byApps = all.length - people.length;
  // Two searches each brought up to `max`; keep the newest `max` of both. The sort is stable,
  // so equal times keep search order.
  const items = people.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, max);
  // PRs the repo search found beyond the requested ones. Overlap past the loaded page is
  // unknown, so this can overcount until everything is loaded.
  const extraTotal = inRepos ? inRepos.total - (inRepos.ids.length - extra.length) : 0;
  const total = found.total + extraTotal - byApps;
  const authors = config.bots.map((b) => `author:${b}`).join(' ');
  return {
    viewer: found.viewer,
    kind,
    total,
    partial: limit < LIST_MAX && items.length < total,
    items,
    allPrRepos: allRepos,
    codegen: {
      count: everything!.total - found.total + byApps,
      url: `https://github.com/pulls?q=${encodeURIComponent(`${LIST_SEARCHES[kind]} ${authors}`)}`,
    },
    fetchedAt: new Date().toISOString(),
  };
}

/** Page through a search for PR ids. */
async function searchIds(gh: GhRunner, q: string, max = LIST_MAX): Promise<{ viewer: string; total: number; ids: string[] }> {
  const ids: string[] = [];
  let after: string | null = null;
  for (;;) {
    const data: any = await graphql(gh, SEARCH_QUERY, { q, first: Math.min(SEARCH_PAGE, max - ids.length), after });
    // Search can return nodes the token cannot see as empty objects.
    for (const node of data.search.nodes) if (node?.id) ids.push(node.id);
    if (!data.search.pageInfo.hasNextPage || ids.length >= max) {
      return { viewer: data.viewer.login, total: data.search.issueCount, ids };
    }
    after = data.search.pageInfo.endCursor;
  }
}

/** Whether a login is automation: a GitHub App, a "[bot]" account, or one listed in the config. */
export function botCheck(config: RevuConfig): (login: string | null | undefined, typename?: string) => boolean {
  const bots = new Set(config.bots.map((b) => b.toLowerCase()));
  return (login, typename) => typename === 'Bot' || (!!login && (login.endsWith('[bot]') || bots.has(login.toLowerCase())));
}

/** Migration and replication tags for a PR, from its changed files, repo and requested teams. */
export function tagsFor(p: { repo: string; authorIsBot: boolean; files: string[]; requested: string[] }, config: RevuConfig): PrTag[] {
  const matches = (patterns: string[]) => patterns.some((re) => p.files.some((f) => new RegExp(re).test(f)));
  const tags: PrTag[] = [];
  if (matches(config.migrationPaths)) tags.push('migration');
  const replicationTeam = p.requested.some((r) => config.replicationTeams.some((t) => r === t || r.endsWith(`/${t}`)));
  if (matches(config.replicationPaths) || (config.replicationRepos.includes(p.repo) && !p.authorIsBot) || replicationTeam) {
    tags.push('replication');
  }
  return tags;
}

export interface LoadedPr {
  /** The ref as asked for; the node may name another repo if it was renamed. */
  asked: string;
  viewer: string;
  /** Null when the ref is an issue, missing or not visible. */
  node: any;
}

const REF_BATCH = 5;

/** Load the given GraphQL PullRequest fields for PRs by ref, in small batches side by side. */
export async function loadPrFields(gh: GhRunner, refs: string[], fields: string): Promise<LoadedPr[]> {
  const load = async (batch: string[]): Promise<LoadedPr[]> => {
    const vars = Object.fromEntries(batch.map((r, i) => [`u${i}`, `https://github.com/${r.replace(/\/(\d+)$/, '/pull/$1')}`]));
    const query = `query(${batch.map((_, i) => `$u${i}: URI!`).join(', ')}) {
      viewer { login }
      ${batch.map((_, i) => `p${i}: resource(url: $u${i}) { ...Fields }`).join('\n      ')}
    }
    fragment Fields on PullRequest { ${fields} }`;
    const data = await graphql<any>(gh, query, vars);
    return batch.map((asked, i) => ({ asked, viewer: data.viewer.login, node: data[`p${i}`] }));
  };
  const batches: string[][] = [];
  for (let i = 0; i < refs.length; i += REF_BATCH) batches.push(refs.slice(i, i + REF_BATCH));
  const loaded = await mapLimit(batches, DETAIL_CONCURRENCY, async (batch) => {
    try {
      return await load(batch);
    } catch {
      // GitHub times out on a batch of large PRs now and then; one at a time gets through.
      return (await mapLimit(batch, DETAIL_CONCURRENCY, (ref) => load([ref]))).flat();
    }
  });
  return loaded.flat();
}

/** Map with at most `limit` calls in flight, keeping input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export interface SummaryContext {
  viewer: string;
  isBot: (login: string | null | undefined, typename?: string) => boolean;
  config: RevuConfig;
}

const DEFAULT_CONTEXT: SummaryContext = { viewer: '', isBot: botCheck(DEFAULT_CONFIG), config: DEFAULT_CONFIG };

/** One search result node as a dashboard row. */
export function summarizePr(n: any, ctx: SummaryContext = DEFAULT_CONTEXT): PrSummary {
  const latest: { state: string; author: { login: string } | null }[] = n.latestReviews?.nodes ?? [];
  const reviewers = latest.filter((r) => r.author).map((r) => ({ login: r.author!.login, state: r.state }));
  const approvers = reviewers.filter((r) => r.state === 'APPROVED').map((r) => r.login);
  const changesRequestedBy = reviewers.filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => r.login);
  const [owner, repo] = n.repository.nameWithOwner.split('/');
  const requestedReviewers: any[] = (n.reviewRequests?.nodes ?? []).map((r: any) => r.requestedReviewer).filter(Boolean);
  const requested = requestedReviewers.map(reviewerName).filter(Boolean);
  const requestedViewer = requestedReviewers.some((r) => r.__typename !== 'Team' && r.login === ctx.viewer)
    ? 'direct'
    : requestedReviewers.some((r) => r.__typename === 'Team')
      ? 'team'
      : null;
  const files: string[] | null = n.files ? n.files.nodes.map((f: any) => f.path) : null;
  const authorIsBot = ctx.isBot(n.author?.login, n.author?.__typename);
  return {
    ref: refString({ owner, repo, number: n.number }),
    repo: n.repository.nameWithOwner,
    number: n.number,
    title: n.title,
    url: n.url,
    author: n.author?.login ?? null,
    authorIsBot,
    state: n.state,
    isDraft: n.isDraft,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    headRefName: n.headRefName,
    baseRefName: n.baseRefName,
    additions: n.additions,
    deletions: n.deletions,
    comments: n.totalCommentsCount ?? 0,
    review: reviewState(n.reviewDecision, approvers, changesRequestedBy, reviewers),
    approvers,
    changesRequestedBy,
    reviewers,
    requested,
    assignees: (n.assignees?.nodes ?? []).map((a: any) => a.login),
    checks: checksState(n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state),
    lastActivity: lastActivity(n.timelineItems?.nodes ?? [], n.createdAt, n.author?.login ?? null, ctx.isBot),
    requestedViewer,
    untagged: false,
    conflicts: n.mergeable === 'CONFLICTING',
    tags: files
      ? tagsFor({ repo: n.repository.nameWithOwner, authorIsBot, files, requested }, ctx.config)
      : [],
  };
}

/**
 * GitHub's reviewDecision when branch protection requires reviews; without that
 * it is null, so fall back to the latest review from each person.
 */
function reviewState(decision: string | null, approvers: string[], changers: string[], reviewers: { state: string }[]): ReviewState {
  if (decision === 'CHANGES_REQUESTED' || (!decision && changers.length)) return 'changes_requested';
  if (decision === 'APPROVED' || (!decision && approvers.length)) return 'approved';
  if (decision === 'REVIEW_REQUIRED') return 'review_required';
  return reviewers.length ? 'commented' : 'none';
}

function reviewerName(r: any): string {
  if (!r) return '';
  if (r.__typename === 'Team') return `${r.organization?.login ?? ''}/${r.slug}`;
  return r.login ?? '';
}

function checksState(rollup: string | undefined): ChecksState {
  if (!rollup) return null;
  if (rollup === 'SUCCESS') return 'success';
  if (rollup === 'FAILURE' || rollup === 'ERROR') return 'failure';
  return 'pending';
}

const REVIEW_VERBS: Record<string, string> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'requested changes',
  COMMENTED: 'reviewed',
  DISMISSED: 'reviewed',
};

/**
 * The newest of the last few timeline items done by a person; bots' comments and
 * pushes are not activity. Commits sit in the timeline at push time but carry
 * their commit date, so the last item is not always the newest.
 */
export function lastActivity(
  nodes: any[],
  createdAt: string,
  author: string | null,
  isBot: (login: string | null | undefined, typename?: string) => boolean = () => false,
): Activity {
  let best: Activity = { at: createdAt, actor: author, what: 'opened' };
  for (const n of nodes) {
    const a = activityOf(n);
    if (a && !isBot(a.actor, a.actorType) && a.at > best.at) best = { at: a.at, actor: a.actor, what: a.what };
  }
  return best;
}

function activityOf(n: any): (Activity & { actorType?: string }) | null {
  const by = (who: any) => ({ actor: who?.login ?? null, actorType: who?.__typename });
  switch (n?.__typename) {
    case 'IssueComment':
      return { at: n.createdAt, ...by(n.author), what: 'commented' };
    case 'PullRequestReview':
      return { at: n.submittedAt ?? n.createdAt, ...by(n.author), what: REVIEW_VERBS[n.state] ?? 'reviewed' };
    case 'PullRequestCommit': {
      const user = n.commit.author?.user?.login;
      const name = n.commit.author?.name ?? null;
      // A commit with no GitHub account behind it ("Devops Albert Bot") is only known by name.
      return { at: n.commit.committedDate, actor: user ?? name, actorType: !user && name && /\bbot\b/i.test(name) ? 'Bot' : undefined, what: 'pushed a commit' };
    }
    case 'HeadRefForcePushedEvent':
      return { at: n.createdAt, ...by(n.actor), what: 'force-pushed' };
    case 'ReviewRequestedEvent':
      return { at: n.createdAt, ...by(n.actor), what: 'requested a review' };
    case 'ReadyForReviewEvent':
      return { at: n.createdAt, ...by(n.actor), what: 'marked it ready' };
    case 'ConvertToDraftEvent':
      return { at: n.createdAt, ...by(n.actor), what: 'converted it to draft' };
    default:
      return null;
  }
}

// ---------- one pull request ----------

/** A GitHub review thread in the shape the review UI renders, plus what the viewer may do to it. */
export interface PrThread extends ThreadView {
  viewerCanResolve: boolean;
  viewerCanUnresolve: boolean;
  viewerCanReply: boolean;
}

export interface PrInfo {
  ref: string;
  id: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  body: string;
  author: string | null;
  state: string;
  isDraft: boolean;
  createdAt: string;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  /** The head branch lives in a fork. */
  isCrossRepository: boolean;
  /** GitHub says it cannot merge cleanly into baseRefName. */
  conflicts: boolean;
  viewerDidAuthor: boolean;
  review: ReviewState;
  /** Asked to review and not done so yet. */
  requestedReviewers: Reviewer[];
  /** The latest review from each person who has reviewed. */
  reviewedBy: { login: string; state: string }[];
  /** GitHub's suggestions, from who has changed the same code. */
  suggestedReviewers: Reviewer[];
}

/** Someone a review can be asked of: a person by login, or a team as "org/slug". */
export interface Reviewer {
  kind: 'user' | 'team';
  login: string;
  name: string | null;
}

export interface PrDetail {
  me: { name: string; kind: ActorKind };
  pr: PrInfo;
  files: FileDiff[];
  threads: PrThread[];
  reviews: Review[];
  pendingReview: { id: string } | null;
}

const THREAD_FIELDS = `
  id isResolved isOutdated path line originalLine diffSide viewerCanResolve viewerCanUnresolve viewerCanReply
  resolvedBy { login }
  comments(first: 100) { nodes { id body createdAt state diffHunk author { __typename login } pullRequestReview { id } } }`;

const DETAIL_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id number title url body state isDraft createdAt headRefName baseRefName headRefOid isCrossRepository mergeable viewerDidAuthor reviewDecision
      author { login }
      repository { nameWithOwner }
      pending: reviews(first: 5, states: [PENDING]) { nodes { id viewerDidAuthor } }
      reviews(last: 100) { nodes { id state body submittedAt createdAt author { __typename login } } }
      latestReviews(first: 20) { nodes { state author { login } } }
      reviewRequests(first: 30) { nodes { requestedReviewer { __typename ... on User { login name } ... on Team { slug name organization { login } } ... on Bot { login } ... on Mannequin { login } } } }
      suggestedReviewers { reviewer { login name } }
      reviewThreads(first: 100) { pageInfo { hasNextPage endCursor } nodes { ${THREAD_FIELDS} } }
    }
  }
}`;

const MORE_THREADS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${THREAD_FIELDS} } }
    }
  }
}`;

export async function getPullRequest(ref: PrRef, gh: GhRunner = runGh): Promise<PrDetail> {
  const vars = { owner: ref.owner, name: ref.repo, number: ref.number };
  const [data, files] = await Promise.all([graphql<any>(gh, DETAIL_QUERY, vars), listFiles(ref, gh)]);
  const pr = data.repository?.pullRequest;
  if (!pr) throw new GitHubError(`pull request ${refString(ref)} not found`);

  const threadNodes = [...pr.reviewThreads.nodes];
  let page = pr.reviewThreads.pageInfo;
  while (page.hasNextPage) {
    const more: any = await graphql(gh, MORE_THREADS_QUERY, { ...vars, after: page.endCursor });
    threadNodes.push(...more.repository.pullRequest.reviewThreads.nodes);
    page = more.repository.pullRequest.reviewThreads.pageInfo;
  }

  const latest: { state: string; author: { login: string } | null }[] = pr.latestReviews.nodes;
  const approvers = latest.filter((r) => r.state === 'APPROVED').map((r) => r.author?.login ?? '');
  const changers = latest.filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => r.author?.login ?? '');
  const pending = pr.pending.nodes.find((r: any) => r.viewerDidAuthor) ?? null;

  return {
    me: { name: data.viewer.login, kind: 'human' },
    pr: {
      ref: refString(ref),
      id: pr.id,
      repo: pr.repository.nameWithOwner,
      number: pr.number,
      title: pr.title,
      url: pr.url,
      body: pr.body ?? '',
      author: pr.author?.login ?? null,
      state: pr.state,
      isDraft: pr.isDraft,
      createdAt: pr.createdAt,
      headRefName: pr.headRefName,
      baseRefName: pr.baseRefName,
      headRefOid: pr.headRefOid,
      isCrossRepository: pr.isCrossRepository ?? false,
      conflicts: pr.mergeable === 'CONFLICTING',
      viewerDidAuthor: pr.viewerDidAuthor,
      review: reviewState(pr.reviewDecision, approvers, changers, latest),
      requestedReviewers: (pr.reviewRequests?.nodes ?? []).map((n: any) => toReviewer(n.requestedReviewer)).filter(Boolean),
      reviewedBy: latest.filter((r) => r.author).map((r) => ({ login: r.author!.login, state: r.state })),
      suggestedReviewers: (pr.suggestedReviewers ?? []).map((s: any) => toReviewer({ __typename: 'User', ...s.reviewer })).filter(Boolean),
    },
    files,
    threads: threadNodes.map(toThread).filter((t): t is PrThread => t !== null),
    reviews: pr.reviews.nodes.filter((r: any) => r.state !== 'PENDING').map(toReview),
    pendingReview: pending ? { id: pending.id } : null,
  };
}

function toReviewer(r: any): Reviewer | null {
  if (!r) return null;
  if (r.__typename === 'Team') return { kind: 'team', login: `${r.organization.login}/${r.slug}`, name: r.name ?? null };
  return r.login ? { kind: 'user', login: r.login, name: r.name ?? null } : null;
}

const REVIEWER_SEARCH_QUERY = `
query($owner: String!, $name: String!, $q: String!) {
  repository(owner: $owner, name: $name) { assignableUsers(first: 10, query: $q) { nodes { login name } } }
}`;

const TEAM_SEARCH_QUERY = `
query($org: String!, $q: String!) {
  organization(login: $org) { teams(first: 10, query: $q) { nodes { slug name } } }
}`;

/**
 * People and teams that can be asked to review a PR, matching what was typed: people who
 * can be assigned in the repo, and teams of the repo's organization.
 */
export async function searchReviewers(ref: PrRef, q: string, gh: GhRunner = runGh): Promise<Reviewer[]> {
  const [users, teams] = await Promise.all([
    graphql<any>(gh, REVIEWER_SEARCH_QUERY, { owner: ref.owner, name: ref.repo, q }),
    // A repo owned by a person has no teams; that is not an error worth showing.
    graphql<any>(gh, TEAM_SEARCH_QUERY, { org: ref.owner, q }).catch(() => null),
  ]);
  return [
    ...(users.repository?.assignableUsers.nodes ?? []).map((u: any) => ({ kind: 'user' as const, login: u.login, name: u.name ?? null })),
    ...(teams?.organization?.teams.nodes ?? []).map((t: any) => ({ kind: 'team' as const, login: `${ref.owner}/${t.slug}`, name: t.name ?? null })),
  ];
}

/** The REST body naming people by login and teams by slug; a team must be in the PR's organization. */
function reviewerBody(ref: PrRef, reviewers: Pick<Reviewer, 'kind' | 'login'>[]) {
  const teams = reviewers.filter((r) => r.kind === 'team').map((r) => {
    const [org, slug] = r.login.split('/');
    if (org.toLowerCase() !== ref.owner.toLowerCase() || !slug) throw new GitHubError(`${r.login} is not a team in ${ref.owner}`);
    return slug;
  });
  return { reviewers: reviewers.filter((r) => r.kind === 'user').map((r) => r.login), team_reviewers: teams };
}

/** Ask people and teams to review a PR. GitHub notifies them. */
export async function requestReviewers(ref: PrRef, reviewers: Pick<Reviewer, 'kind' | 'login'>[], gh: GhRunner = runGh): Promise<void> {
  await gh(['api', '-X', 'POST', `repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/requested_reviewers`, '--input', '-'], reviewerBody(ref, reviewers));
}

/** Withdraw review requests that have not been answered. */
export async function removeReviewRequests(ref: PrRef, reviewers: Pick<Reviewer, 'kind' | 'login'>[], gh: GhRunner = runGh): Promise<void> {
  await gh(['api', '-X', 'DELETE', `repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/requested_reviewers`, '--input', '-'], reviewerBody(ref, reviewers));
}

async function listFiles(ref: PrRef, gh: GhRunner): Promise<FileDiff[]> {
  // --slurp wraps each page in an outer array.
  const out = await gh(['api', '--paginate', '--slurp', `repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/files?per_page=100`]);
  return filesFromApi((JSON.parse(out) as any[][]).flat());
}

const FILE_STATUS: Record<string, FileDiff['status']> = {
  added: 'added',
  removed: 'deleted',
  renamed: 'renamed',
  copied: 'added',
};

/** The pulls/files API's per-file patches as parsed diffs. A file without a patch is binary or too large. */
export function filesFromApi(items: any[]): FileDiff[] {
  return items
    .map((f): FileDiff => {
      const hunks = f.patch ? (parseUnifiedDiff(`diff --git a/${f.filename} b/${f.filename}\n${f.patch}\n`)[0]?.hunks ?? []) : [];
      return {
        path: f.filename,
        oldPath: f.previous_filename ?? null,
        status: FILE_STATUS[f.status] ?? 'modified',
        binary: !f.patch && f.changes > 0,
        hunks,
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

export function toThread(n: any): PrThread | null {
  const comments: any[] = n.comments?.nodes ?? [];
  if (comments.length === 0) return null;
  const first = comments[0];
  const side: Side = n.diffSide === 'LEFT' ? 'old' : 'new';
  return {
    id: n.id,
    reviewId: first.pullRequestReview?.id ?? null,
    author: first.author?.login ?? 'ghost',
    authorKind: authorKind(first.author),
    file: n.path,
    anchor: { side, line: n.originalLine ?? n.line ?? 0, text: lastHunkLine(first.diffHunk), before: [], after: [] },
    status: (n.isResolved ? 'resolved' : 'open') as Status,
    resolvedBy: n.resolvedBy?.login ?? null,
    createdAt: first.createdAt,
    updatedAt: comments.at(-1).createdAt,
    messages: comments.map(toMessage),
    location: { line: n.isOutdated ? null : (n.line ?? null), outdated: !!n.isOutdated },
    pending: first.state === 'PENDING',
    snippet: null,
    viewerCanResolve: !!n.viewerCanResolve,
    viewerCanUnresolve: !!n.viewerCanUnresolve,
    viewerCanReply: !!n.viewerCanReply,
  };
}

function toMessage(c: any): Message {
  const { body, suggestion } = splitSuggestion(c.body ?? '');
  return { id: c.id, author: c.author?.login ?? 'ghost', authorKind: authorKind(c.author), body, suggestion, at: c.createdAt };
}

const GH_VERDICTS: Record<string, Verdict> = { APPROVED: 'approve', CHANGES_REQUESTED: 'request_changes' };

function toReview(r: any): Review {
  return {
    id: r.id,
    author: r.author?.login ?? 'ghost',
    authorKind: authorKind(r.author),
    state: 'submitted',
    verdict: GH_VERDICTS[r.state] ?? 'comment',
    summary: r.body ?? '',
    createdAt: r.createdAt,
    submittedAt: r.submittedAt ?? r.createdAt,
  };
}

function authorKind(author: any): ActorKind {
  return author?.__typename === 'Bot' ? 'agent' : 'human';
}

/** The commented line: GitHub's diff hunk for a comment ends at it. */
function lastHunkLine(hunk: string | null | undefined): string {
  const line = (hunk ?? '').split('\n').at(-1) ?? '';
  return /^[-+ ]/.test(line) ? line.slice(1) : line;
}

const SUGGESTION_BLOCK = /\n*```suggestion[^\n]*\n([\s\S]*?)\n?```\s*$/;

/** Pull a trailing ```suggestion block out of a comment body, as GitHub writes it. */
export function splitSuggestion(text: string): { body: string; suggestion: string | null } {
  const m = SUGGESTION_BLOCK.exec(text);
  if (!m) return { body: text, suggestion: null };
  return { body: text.slice(0, m.index).trimEnd(), suggestion: m[1] };
}

/** A comment body with revu's suggestion as a GitHub suggestion block. */
export function withSuggestion(body: string, suggestion: string | null | undefined): string {
  if (suggestion === null || suggestion === undefined) return body;
  return `${body}\n\n\`\`\`suggestion\n${suggestion}\n\`\`\``;
}

// ---------- writing to a pull request ----------

const GH_EVENTS: Record<Verdict, string> = { approve: 'APPROVE', request_changes: 'REQUEST_CHANGES', comment: 'COMMENT' };

export interface PrComment {
  file: string;
  line: number;
  side: Side;
  body: string;
  suggestion?: string | null;
}

function threadInput(c: PrComment) {
  return { path: c.file, line: c.line, side: c.side === 'old' ? 'LEFT' : 'RIGHT', body: withSuggestion(c.body, c.suggestion) };
}

async function prIds(ref: PrRef, gh: GhRunner): Promise<{ id: string; headRefOid: string }> {
  const data: any = await graphql(
    gh,
    `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { id headRefOid } } }`,
    { owner: ref.owner, name: ref.repo, number: ref.number },
  );
  const pr = data.repository?.pullRequest;
  if (!pr) throw new GitHubError(`pull request ${refString(ref)} not found`);
  return pr;
}

/** Post one line comment immediately, as GitHub's "Add single comment" does: a review holding just it. */
export async function postSingleComment(ref: PrRef, c: PrComment, gh: GhRunner = runGh): Promise<void> {
  const pr = await prIds(ref, gh);
  await graphql(
    gh,
    `mutation($input: AddPullRequestReviewInput!) { addPullRequestReview(input: $input) { pullRequestReview { id } } }`,
    { input: { pullRequestId: pr.id, commitOID: pr.headRefOid, event: 'COMMENT', threads: [threadInput(c)] } },
  );
}

/** Start the viewer's pending review on GitHub. Its comments stay private until it is submitted. */
export async function startPendingReview(ref: PrRef, gh: GhRunner = runGh): Promise<string> {
  const pr = await prIds(ref, gh);
  const data: any = await graphql(
    gh,
    `mutation($input: AddPullRequestReviewInput!) { addPullRequestReview(input: $input) { pullRequestReview { id } } }`,
    { input: { pullRequestId: pr.id, commitOID: pr.headRefOid } },
  );
  return data.addPullRequestReview.pullRequestReview.id;
}

export async function addPendingComment(reviewId: string, c: PrComment, gh: GhRunner = runGh): Promise<void> {
  await graphql(
    gh,
    `mutation($input: AddPullRequestReviewThreadInput!) { addPullRequestReviewThread(input: $input) { thread { id } } }`,
    { input: { pullRequestReviewId: reviewId, ...threadInput(c) } },
  );
}

/**
 * Submit the pending review, or with no reviewId post a review that has only a
 * verdict and summary (e.g. a bare approval).
 */
export async function submitPrReview(
  ref: PrRef,
  reviewId: string | null,
  verdict: Verdict,
  summary: string,
  gh: GhRunner = runGh,
): Promise<void> {
  const body = summary.trim();
  if (reviewId) {
    await graphql(
      gh,
      `mutation($input: SubmitPullRequestReviewInput!) { submitPullRequestReview(input: $input) { pullRequestReview { id } } }`,
      { input: { pullRequestReviewId: reviewId, event: GH_EVENTS[verdict], body } },
    );
    return;
  }
  if (verdict === 'comment' && !body) throw new GitHubError('a comment review needs a summary or at least one comment');
  const pr = await prIds(ref, gh);
  await graphql(
    gh,
    `mutation($input: AddPullRequestReviewInput!) { addPullRequestReview(input: $input) { pullRequestReview { id } } }`,
    { input: { pullRequestId: pr.id, commitOID: pr.headRefOid, event: GH_EVENTS[verdict], body } },
  );
}

/** Close a PR without merging it. It can be reopened on GitHub. */
export async function closePullRequest(ref: PrRef, gh: GhRunner = runGh): Promise<void> {
  const { id } = await prIds(ref, gh);
  await graphql(gh, `mutation($input: ClosePullRequestInput!) { closePullRequest(input: $input) { pullRequest { id } } }`, { input: { pullRequestId: id } });
}

/** Take a draft PR out of draft. GitHub then notifies its reviewers. */
export async function markReadyForReview(ref: PrRef, gh: GhRunner = runGh): Promise<void> {
  const { id } = await prIds(ref, gh);
  await graphql(
    gh,
    `mutation($input: MarkPullRequestReadyForReviewInput!) { markPullRequestReadyForReview(input: $input) { pullRequest { id } } }`,
    { input: { pullRequestId: id } },
  );
}

export async function discardPendingReview(reviewId: string, gh: GhRunner = runGh): Promise<void> {
  await graphql(
    gh,
    `mutation($input: DeletePullRequestReviewInput!) { deletePullRequestReview(input: $input) { pullRequestReview { id } } }`,
    { input: { pullRequestReviewId: reviewId } },
  );
}

/** Reply to a review thread, posted immediately. */
export async function replyToThread(threadId: string, body: string, gh: GhRunner = runGh): Promise<void> {
  await graphql(
    gh,
    `mutation($input: AddPullRequestReviewThreadReplyInput!) { addPullRequestReviewThreadReply(input: $input) { comment { id } } }`,
    { input: { pullRequestReviewThreadId: threadId, body } },
  );
}

export async function setThreadResolved(threadId: string, resolved: boolean, gh: GhRunner = runGh): Promise<void> {
  const name = resolved ? 'resolveReviewThread' : 'unresolveReviewThread';
  const type = resolved ? 'ResolveReviewThreadInput' : 'UnresolveReviewThreadInput';
  await graphql(gh, `mutation($input: ${type}!) { ${name}(input: $input) { thread { id } } }`, { input: { threadId } });
}
