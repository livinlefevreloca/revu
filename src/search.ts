import { type GhRunner, loadPrFields, runGh } from './github.ts';

/**
 * Full-text search over pull requests: everything the dashboard row does not show. The
 * text is kept in memory per PR and only loaded again once the PR's updatedAt moves.
 */

/** One searchable piece of a PR, and how to name it: "description", "comment by bo", "file". */
interface Passage {
  where: string;
  text: string;
}

export interface SearchHit {
  /** Index into the searched terms. */
  term: number;
  where: string;
  snippet: string;
}

/** A PR to search, as the dashboard list has it. */
export interface PrVersion {
  ref: string;
  updatedAt: string;
}

const PERSON = '__typename login ... on User { name }';
const TEXT_FIELDS = `
  body
  author { ${PERSON} }
  labels(first: 30) { nodes { name } }
  milestone { title }
  assignees(first: 10) { nodes { login name } }
  reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login name } ... on Team { slug name } } } }
  closingIssuesReferences(first: 10) { nodes { number title } }
  files(first: 100) { nodes { path } }
  commits(last: 50) { nodes { commit { message author { name } } } }
  comments(last: 100) { nodes { body author { ${PERSON} } } }
  reviews(last: 50) { nodes { body author { ${PERSON} } comments(first: 30) { nodes { body } } } }`;

const SNIPPET_BEFORE = 40;
const SNIPPET_AFTER = 100;

export class PrSearch {
  private readonly gh: GhRunner;
  private readonly entries = new Map<string, { updatedAt: string; passages: Promise<Passage[]> }>();

  constructor(gh: GhRunner = runGh) {
    this.gh = gh;
  }

  /** Load the text of PRs that are new or changed since they were last loaded. */
  async index(prs: PrVersion[]): Promise<void> {
    const stale = prs.filter((p) => this.entries.get(p.ref)?.updatedAt !== p.updatedAt);
    if (stale.length) {
      const loading = loadPrFields(this.gh, stale.map((p) => p.ref), TEXT_FIELDS).then((all) => new Map(all.map((l) => [l.asked, l.node ? passagesOf(l.node) : []])));
      for (const { ref, updatedAt } of stale) {
        const entry = { updatedAt, passages: loading.then((m) => m.get(ref) ?? []) };
        this.entries.set(ref, entry);
        // Forget a failed load, so the next search tries again.
        entry.passages.catch(() => this.entries.get(ref) === entry && this.entries.delete(ref));
      }
    }
    await Promise.all(prs.map((p) => this.entries.get(p.ref)?.passages));
  }

  /** The first place each term appears in each PR, ignoring case. PRs with no hits are left out. */
  async search(prs: PrVersion[], terms: string[]): Promise<Record<string, SearchHit[]>> {
    await this.index(prs);
    const wanted = terms.map((t) => t.toLowerCase());
    const found: Record<string, SearchHit[]> = {};
    for (const { ref } of prs) {
      const passages = (await this.entries.get(ref)?.passages) ?? [];
      const hits: SearchHit[] = [];
      wanted.forEach((term, i) => {
        for (const { where, text } of passages) {
          const at = text.toLowerCase().indexOf(term);
          if (at < 0) continue;
          hits.push({ term: i, where, snippet: snippet(text, at, term.length) });
          break;
        }
      });
      if (hits.length) found[ref] = hits;
    }
    return found;
  }
}

function snippet(text: string, at: number, length: number): string {
  const start = Math.max(0, at - SNIPPET_BEFORE);
  const end = Math.min(text.length, at + length + SNIPPET_AFTER);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

/** Everything searchable in a PR, most telling first: a term is reported at its first hit. */
function passagesOf(n: any): Passage[] {
  const passages: Passage[] = [];
  const add = (where: string, text: string | null | undefined) => {
    // HTML comments are template instructions nobody sees. Collapsed whitespace lets a phrase match across lines.
    const clean = (text ?? '').replace(/<!--[\s\S]*?-->/g, ' ').replace(/\s+/g, ' ').trim();
    if (clean) passages.push({ where, text: clean });
  };
  const name = (p: any) => [p?.name, p?.login ?? p?.slug].filter(Boolean).join(' ');
  const by = (p: any) => p?.login ?? 'ghost';

  add('author', name(n.author));
  for (const l of n.labels?.nodes ?? []) add('label', l.name);
  add('milestone', n.milestone?.title);
  add('description', n.body);
  for (const c of n.comments.nodes) add(`comment by ${by(c.author)}`, c.body);
  for (const r of n.reviews.nodes) {
    add(`review by ${by(r.author)}`, r.body);
    for (const c of r.comments.nodes) add(`review comment by ${by(r.author)}`, c.body);
  }
  for (const i of n.closingIssuesReferences?.nodes ?? []) add('linked issue', `#${i.number} ${i.title}`);
  for (const f of n.files?.nodes ?? []) add('changed file', f.path);
  for (const { commit } of n.commits.nodes) add('commit', commit.message);
  for (const r of n.reviewRequests.nodes) add('requested reviewer', name(r.requestedReviewer));
  for (const a of n.assignees.nodes) add('assignee', name(a));
  for (const x of [...n.reviews.nodes, ...n.comments.nodes]) add('person', name(x.author));
  for (const { commit } of n.commits.nodes) add('commit author', commit.author?.name);
  return passages;
}
