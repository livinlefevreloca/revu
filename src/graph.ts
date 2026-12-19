import { DEFAULT_CONFIG, type RevuConfig } from './config.ts';
import { type GhRunner, PR_FIELDS, type PrRef, type PrSummary, botCheck, graphql, loadPrFields, mapLimit, refString, runGh, summarizePr } from './github.ts';

/**
 * The PRs connected to a set of starting PRs: ones that mention each other in a
 * description, comment or review, and ones on a branch of the same name. Links are
 * followed in both directions, through open, merged and closed PRs alike, up to
 * `depth` links from a start (at most MAX_DEPTH). Two links find every PR that refers to the same PR;
 * without a limit, long-lived repos connect nearly everything.
 */

export type MentionPlace = 'description' | 'comment' | 'review';

export interface PrEdge {
  from: string;
  to: string;
  /** mention: `from` mentions `to`. branch: both have the same head branch name. */
  kind: 'mention' | 'branch';
  /** Where the mentions are. Empty when only GitHub's own cross-reference shows it. */
  places: MentionPlace[];
}

export interface PrGraph {
  viewer: string;
  starts: string[];
  items: PrSummary[];
  /** Ref -> the fewest links from it to a starting PR; 0 for the starting ones. */
  distances: Record<string, number>;
  edges: PrEdge[];
  /** PRs with so many links that they were not followed, e.g. a release listing every PR in it. */
  hubs: { ref: string; links: number }[];
  /** The graph was cut off at MAX_PRS. */
  truncated: boolean;
  fetchedAt: string;
}

export const MAX_PRS = 100;
/** A PR reached with more links than this is shown, but its links are not followed. Starting PRs always are. */
export const HUB_LINKS = 25;
export const DEFAULT_DEPTH = 2;
export const MAX_DEPTH = 3;
const CONCURRENCY = 6;
/** Head branches that say nothing about what a PR is for. */
const SHARED_BRANCHES = new Set(['main', 'master', 'develop', 'dev', 'staging', 'production', 'prod', 'release']);

const LINK_FIELDS = `
  body
  issueComments: comments(last: 50) { nodes { body } }
  reviewBodies: reviews(last: 50) { nodes { body comments(first: 20) { nodes { body } } } }
  mentionedBy: timelineItems(last: 100, itemTypes: [CROSS_REFERENCED_EVENT]) {
    nodes { ... on CrossReferencedEvent { source { ... on PullRequest { number repository { nameWithOwner } } } } }
  }`;

const BRANCH_QUERY = `
query($q: String!) {
  search(query: $q, type: ISSUE, first: 50) { nodes { ... on PullRequest { number headRefName repository { nameWithOwner } } } }
}`;

/**
 * PRs (or issues; the text cannot tell) mentioned in Markdown: GitHub URLs, owner/repo#1,
 * and #1 for the same repo. Code and HTML comments are skipped, as GitHub does. Once a
 * text has named other/repo#1, a later bare #1 is taken to mean that PR again.
 */
export function mentionsIn(text: string, repo: string): string[] {
  const prose = text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/^ {0,3}(```+|~~~+)[\s\S]*?(?:^ {0,3}\1[`~]*\s*$|$(?![\s\S]))/gm, ' ')
    .replace(/(`+)[^`][\s\S]*?\1/g, ' ');
  const found = new Set<string>();
  const bare: string[] = [];
  for (const m of prose.matchAll(/https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)/g)) found.add(`${m[1]}/${m[2]}`);
  for (const m of prose.matchAll(/(?<![\w/.#&-])([\w-]+\/[\w.-]+)?#(\d+)\b/g)) m[1] ? found.add(`${m[1]}/${m[2]}`) : bare.push(m[2]);
  const named = new Set([...found].map((ref) => ref.split('/')[2]));
  for (const n of bare) if (!named.has(n)) found.add(`${repo}/${n}`);
  return [...found];
}

export async function connectedPullRequests(
  starts: PrRef[],
  config: RevuConfig = DEFAULT_CONFIG,
  gh: GhRunner = runGh,
  depth = DEFAULT_DEPTH,
): Promise<PrGraph> {
  // Depth 0 loads only the given PRs, for showing a chosen set.
  if (!Number.isInteger(depth) || depth < 0 || depth > MAX_DEPTH) throw new RangeError(`depth must be 0 to ${MAX_DEPTH}`);
  // Text can mention any repo on GitHub; only ones with a starting PR's owner are followed.
  const owners = new Set(starts.map((s) => s.owner.toLowerCase()));
  const inScope = (ref: string) => owners.has(ref.split('/')[0].toLowerCase());
  const isBot = botCheck(config);
  const startRefs = new Set(starts.map(refString));

  const items = new Map<string, PrSummary>();
  const distances: Record<string, number> = {};
  // Every ref asked for -> the PR's current ref (repos get renamed), or null when it is not a PR.
  const resolved = new Map<string, string | null>();
  const edges = new Map<string, PrEdge>();
  const link = (kind: PrEdge['kind'], from: string, to: string, place?: MentionPlace) => {
    const key = `${kind} ${from} ${to}`;
    const edge = edges.get(key) ?? { from, to, kind, places: [] };
    if (place && !edge.places.includes(place)) edge.places.push(place);
    edges.set(key, edge);
  };
  const hubs: PrGraph['hubs'] = [];
  const branches = new Set<string>();
  let viewer = '';
  let truncated = false;

  let frontier = [...startRefs];
  for (let distance = 0; frontier.length && distance <= depth; distance++) {
    const room = MAX_PRS - items.size;
    if (frontier.length > room) truncated = true;
    frontier = frontier.slice(0, room);
    const next = new Set<string>();
    const newBranches = new Map<string, string>();

    const loaded = await loadPrFields(gh, frontier, depth ? `${PR_FIELDS} ${LINK_FIELDS}` : PR_FIELDS);
    for (const { asked, viewer: login, node } of loaded) {
      viewer = login;
      const summary = node?.number ? summarizePr(node, { viewer, isBot, config }) : null;
      resolved.set(asked, summary?.ref ?? null);
      if (!summary || items.has(summary.ref)) continue;
      const { ref, repo, headRefName: branch } = summary;
      resolved.set(ref, ref);
      items.set(ref, summary);
      distances[ref] = distance;

      if (!depth) continue;
      const links = new Set<string>();
      const mentions = (text: string, place: MentionPlace) => {
        for (const to of mentionsIn(text ?? '', repo)) {
          if (to === ref || !inScope(to)) continue;
          link('mention', ref, to, place);
          links.add(to);
        }
      };
      mentions(node.body, 'description');
      for (const c of node.issueComments.nodes) mentions(c.body, 'comment');
      for (const r of node.reviewBodies.nodes) {
        mentions(r.body, 'review');
        for (const c of r.comments.nodes) mentions(c.body, 'review');
      }
      for (const { source } of node.mentionedBy.nodes) {
        if (!source?.number) continue; // an issue
        const from = `${source.repository.nameWithOwner}/${source.number}`;
        if (from === ref || !inScope(from)) continue;
        link('mention', from, ref);
        links.add(from);
      }

      if (links.size > HUB_LINKS && !startRefs.has(asked)) hubs.push({ ref, links: links.size });
      else for (const l of links) next.add(l);
      if (distance < depth && !branches.has(branch) && !SHARED_BRANCHES.has(branch)) {
        branches.add(branch);
        newBranches.set(branch, ref);
      }
    }

    await mapLimit([...newBranches], CONCURRENCY, async ([branch, ref]) => {
      const q = `is:pr head:"${branch}" ${[...owners].map((o) => `user:${o}`).join(' ')}`;
      const { search } = await graphql<any>(gh, BRANCH_QUERY, { q });
      for (const n of search.nodes) {
        // The search also matches longer and similar names.
        if (n?.headRefName !== branch) continue;
        const other = `${n.repository.nameWithOwner}/${n.number}`;
        if (other === ref) continue;
        link('branch', ref, other);
        next.add(other);
      }
    });
    frontier = [...next].filter((r) => !resolved.has(r));
  }

  // Keep links between PRs that are in the graph; the rest were issues, or past a hub or the cap.
  const kept = new Map<string, PrEdge>();
  for (const e of edges.values()) {
    const [from, to] = [resolved.get(e.from), resolved.get(e.to)];
    if (!from || !to || from === to) continue;
    const key = `${e.kind} ${from} ${to}`;
    const seen = kept.get(key);
    if (seen) seen.places = [...new Set([...seen.places, ...e.places])];
    else kept.set(key, { ...e, from, to });
  }
  return {
    viewer,
    starts: [...startRefs].map((r) => resolved.get(r)).filter((r): r is string => !!r),
    items: [...items.values()],
    distances,
    edges: [...kept.values()],
    hubs,
    truncated,
    fetchedAt: new Date().toISOString(),
  };
}
