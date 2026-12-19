// revu web UI: one module, no build step. State lives in `state`; every change
// calls render(), which rebuilds the page from it while keeping drafts and focus.

import hljs from '/vendor/highlight.js';
import { initResolver, openResolver, renderResolver, resolverAction, resolverEvent, resolverSelect } from '/resolve.js';

const state = {
  /** "prs" (the pull request dashboard), "pr" (one pull request) or "local" (a worktree's uncommitted changes). */
  view: 'prs',
  me: null,
  repos: [],
  repoFilter: '',
  /** Sidebar sections folded away: "repos", "files". */
  foldedSections: new Set((storageGet('revu.folded') ?? '').split(',').filter(Boolean)),
  /** PR view: narrows the sidebar's file tree by path. Cleared when another PR opens. */
  fileFilter: '',
  repoId: null,
  /** The open pull request as "owner/repo/number". */
  prRef: null,
  /** Dashboard: which list, the loaded lists by kind, and how they are arranged. */
  prKind: storageGet('revu.prKind') === 'review' ? 'review' : 'authored',
  prLists: {},
  /** PR ref -> { clone, repo }: the local clone and the worktree holding the PR's branch. */
  prLocal: {},
  /** Worktree id -> { refs, defaultBranch }: bases to offer in base mode. */
  refs: {},
  prError: null,
  prFilter: '',
  /** The connected view's own search, so a search that found its starting PR does not hide the rest. */
  graphFilter: '',
  /** The last full-text search: { key, terms, hits: ref -> [{ term, where, snippet }], loading, error }. */
  prSearch: null,
  /** Review list only: "all", "migration" or "replication". */
  prTag: storageGet('revu.prTag') ?? 'all',
  prSort: readJson(storageGet('revu.prSort')).key ? readJson(storageGet('revu.prSort')) : { key: 'activity', dir: 'desc' },
  /** How the dashboard groups rows: "repo", "branch" or "none". */
  prGroup: { off: 'none', none: 'none', branch: 'branch' }[storageGet('revu.prGroup')] ?? 'repo',
  /** Refs ticked on the dashboard. Kept across tabs, filters and the connected view. */
  selected: new Set(),
  /** The connected-PRs view: { refs, data, loading, error }, or null for the normal lists. */
  graph: null,
  graphOpenOnly: false,
  /** Like prGroup, for the connected view, which also has "distance": links from the starting PRs. */
  graphGroup: 'distance',
  mode: storageGet('revu.mode') ?? 'unstaged',
  data: null,
  /** Open line composer: { file, line, side }. */
  composer: null,
  /** Draft text keyed by data-draft, so live refreshes never lose typing. */
  drafts: {},
  suggesting: new Set(),
  openReplies: new Set(),
  expanded: new Set(),
  collapsedFiles: new Set(),
  /** Viewed files start collapsed; this holds the ones reopened anyway. */
  openedFiles: new Set(),
  collapsedDirs: new Set(),
  /** "repo:path" -> fingerprint of the diff when marked viewed; a new change un-views it, like GitHub. */
  viewed: readJson(storageGet('revu.viewed')),
  /** Large files the user chose to render. */
  loadedFiles: new Set(),
  reviewOpen: false,
  /** Pinned views from the server, whether their menu is open, and the pin being renamed. */
  pins: [],
  pinsOpen: false,
  /** The selection bar's Actions menu is open. */
  bulkMenu: false,
  /**
   * The request-review picker: { scope, q, results, loading, error }, or null when closed. Scope "pr" is
   * the open PR's header; "selection" is the selected PRs, from the selection bar.
   */
  picker: null,
  renamingPin: null,
  /** Draft key of a textarea an action just opened; the next render focuses it once. */
  autofocus: null,
  busy: false,
};

const $ = (sel) => document.querySelector(sel);

// ---------- data ----------

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

// Raw JSON of the last responses: a live update that changes nothing skips the re-render.
let lastRepos = '';
let lastDiff = '';
let diffSeq = 0;

/** Load the repo list; resolves true when it changed. */
async function loadRepos() {
  const json = await api('/api/repos');
  const raw = JSON.stringify(json);
  if (raw === lastRepos) return false;
  lastRepos = raw;
  const { me, repos } = json;
  state.me = me;
  state.repos = repos.sort(
    (a, b) => repoName(a).localeCompare(repoName(b)) || a.commonDir.localeCompare(b.commonDir) || isLinked(a) - isLinked(b) || a.name.localeCompare(b.name),
  );
  if (!state.repoId || !repos.some((r) => r.id === state.repoId)) {
    state.repoId = (repos.find((r) => r.changed > 0 || r.open > 0) ?? repos[0])?.id ?? null;
  }
  return true;
}

/**
 * Load the selected repo's diff, or in PR view the pull request (same shape: files,
 * threads, reviews, pendingReview). Resolves true when it changed and is still the latest request.
 */
async function loadDiff() {
  const seq = ++diffSeq;
  if (state.view === 'prs') return false;
  const target = state.view === 'pr' ? state.prRef : state.repoId;
  if (!target) {
    state.data = null;
    return true;
  }
  const json = await api(
    state.view === 'pr'
      ? `/api/pr?pr=${encodeURIComponent(state.prRef)}`
      : `/api/diff?repo=${encodeURIComponent(state.repoId)}&mode=${state.mode}${state.mode === 'base' ? `&base=${encodeURIComponent(baseFor(state.repoId))}` : ''}`,
  );
  // A newer request (repo or mode switch) superseded this one while it was in flight.
  if (seq !== diffSeq) return false;
  const raw = JSON.stringify(json);
  if (raw === lastDiff) return false;
  lastDiff = raw;
  state.data = json;
  return true;
}

/**
 * Load a dashboard list. The server keeps both lists built and answers from its cache at
 * once; force waits for a fresh GitHub search. Quiet loads (preloads, pushes, polls) show
 * no loading state and keep the last list on failure.
 */
async function loadPrs({ kind = state.prKind, force = false, quiet = false } = {}) {
  const shown = () => kind === state.prKind;
  if (!quiet && shown()) {
    state.prLoading = true;
    if (state.view === 'prs') renderMain();
  }
  try {
    state.prLists[kind] = await api(`/api/prs?kind=${kind}${force ? '&refresh=1' : ''}`);
    if (shown()) state.prError = null;
  } catch (err) {
    if (!quiet && shown()) state.prError = err.message;
  } finally {
    if (!quiet && shown()) state.prLoading = false;
  }
  if (state.view === 'prs') renderDashboard();
}

/** Load the PRs connected to the given ones, keeping the last result on screen while refreshing. */
/** Load a connected or selected-only view; the server answers from its cache unless fresh is asked for. */
async function loadGraph(refs, depth, fresh = false) {
  const same = state.graph?.refs.join() === refs.join();
  // Keeps the last result on screen while another distance loads.
  const graph = { refs, depth, data: same ? state.graph.data : null, loading: true, error: null };
  state.graph = graph;
  renderDashboard();
  try {
    graph.data = { ...(await api(`/api/prs/graph?prs=${refs.map(encodeURIComponent).join(',')}&depth=${depth}${fresh ? '&refresh=1' : ''}`)), kind: 'graph', depth };
  } catch (err) {
    graph.error = err.message;
    if (graph.data) toast(err.message);
  } finally {
    graph.loading = false;
  }
  if (state.graph === graph && state.view === 'prs') renderDashboard();
}

/** What the search box holds on the page shown: the connected view's search or the list's. */
const filterText = () => (state.graph ? state.graphFilter : state.prFilter);

const GRAPH_DEPTHS = [1, 2, 3];
// ---------- view settings in the address ----------
// A dashboard view's address holds everything that shapes it, so a refresh, a pin or a copied
// link opens it the same way: #prs=<kind>[&graph=|&set=refs][&depth=n][&q=search][&group=g]
// [&open=1][&tag=t][&sort=key-dir]. Changing a setting replaces the address without new history.

const DEFAULT_SORT = { key: 'activity', dir: 'desc' };
const GROUPS = ['repo', 'branch', 'none', 'distance'];
/** Encode a value for the address, leaving / and , readable. */
const enc = (v) => encodeURIComponent(v).replace(/%2F/gi, '/').replace(/%2C/gi, ',');

function dashHash({ kind = state.prKind, refs = null, depth = 2, q = '', group = null, open = false, tag = 'all', sort = state.prSort } = {}) {
  const parts = [`prs=${kind}`];
  if (refs) parts.push(depth === 0 ? `set=${refs.join(',')}` : `graph=${refs.join(',')}`);
  if (refs && depth !== 0 && depth !== 2) parts.push(`depth=${depth}`);
  if (q.trim()) parts.push(`q=${enc(q)}`);
  if (group) parts.push(`group=${group}`);
  if (open) parts.push('open=1');
  if (!refs && kind === 'review' && tag !== 'all') parts.push(`tag=${tag}`);
  if (sort.key !== DEFAULT_SORT.key || sort.dir !== DEFAULT_SORT.dir) parts.push(`sort=${sort.key}-${sort.dir}`);
  return `#${parts.join('&')}`;
}

/** A new connected view of refs, or the "only these PRs" view at depth 0, with nothing filtered. */
const graphHash = (refs, depth = 2) => dashHash({ refs, depth });
/** The list with its own search, grouping and tag. */
const listHash = (kind = state.prKind) => dashHash({ kind, q: state.prFilter, group: state.prGroup, tag: state.prTag });
/** The connected or selected-only view on screen, with its settings; another depth if given. */
const graphViewHash = (depth = state.graph.depth) =>
  dashHash({ refs: state.graph.refs, depth, q: state.graphFilter, group: graphGrouping(), open: state.graphOpenOnly });

/** Write the dashboard's settings into the address, and remember it for the way back from a PR. */
function syncHash() {
  if (state.view !== 'prs') return;
  const hash = state.graph ? graphViewHash() : listHash();
  if (location.hash !== hash) history.replaceState(null, '', hash);
  state.lastDashHash = hash;
  renderPins();
}
/** How the connected view is grouped; the selected-only view has no distances to group by. */
const graphGrouping = () => (state.graph?.depth === 0 && state.graphGroup === 'distance' ? 'repo' : state.graphGroup);

const inPr = () => state.view === 'pr';

/** Which repo or pull request a mutation targets. */
function target() {
  return inPr() ? { pr: state.prRef } : { repo: state.repoId };
}

/** Local endpoints write to revu's store; their /api/pr/ twins write to GitHub. */
function endpoint(path) {
  return inPr() ? path.replace('/api/', '/api/pr/') : path;
}

/**
 * Reload the diff and the repo list in parallel. The repo list runs git status
 * in every repo, so the diff renders as soon as it arrives instead of waiting.
 */
async function refresh({ repos = true, diff = true } = {}) {
  try {
    await Promise.all([
      diff && loadDiff().then((changed) => changed && render()),
      repos && state.view === 'local' && loadRepos().then((changed) => changed && renderChrome()),
    ]);
  } catch (err) {
    toast(err.message);
    if (!state.data && state.view !== 'prs') {
      state.loadError = err.message;
      renderMain();
    }
  }
}

/** Run a mutation, then reload; errors (e.g. a status rule) surface as a toast. */
async function act(path, body, after) {
  if (state.busy) return;
  state.busy = true;
  if (inPr()) toast('Posting to GitHub…');
  try {
    await api(endpoint(path), { ...target(), ...body });
    after?.();
    render();
    await refresh();
  } catch (err) {
    toast(err.message);
    return;
  } finally {
    state.busy = false;
  }
  if (inPr()) toast('Posted to GitHub');
}

// ---------- rendering ----------

function render() {
  const focus = captureFocus();
  const anchor = captureScrollAnchor();
  renderTopbar();
  renderSidebar();
  renderMain();
  restoreScrollAnchor(anchor);
  restoreFocus(focus);
}

// Every render replaces the diff's HTML. Offscreen files use content-visibility,
// so the new elements above the viewport start at an estimated height and the
// page would jump. Instead, pin one element (the one just clicked, or the one at
// the top of the viewport) to the same screen position across the render.
let lastClicked = null;

function scroller() {
  const main = $('#main');
  return main.scrollHeight > main.clientHeight ? main : document.scrollingElement;
}

function captureScrollAnchor() {
  let el = lastClicked?.isConnected ? lastClicked.closest('[data-anchor]') : null;
  lastClicked = null;
  if (!el) {
    const box = $('#main').getBoundingClientRect();
    el = document.elementFromPoint(box.left + 60, Math.max(box.top, 0) + 60)?.closest('#main [data-anchor]');
  }
  return el ? { key: el.dataset.anchor, top: el.getBoundingClientRect().top } : null;
}

function restoreScrollAnchor(anchor) {
  if (!anchor) return;
  const el = $('#main').querySelector(`[data-anchor="${CSS.escape(anchor.key)}"]`);
  if (el) scroller().scrollTop += el.getBoundingClientRect().top - anchor.top;
}

/** Topbar and sidebar only, for repo-list updates and the review popover. */
function renderChrome() {
  const focus = captureFocus();
  renderTopbar();
  renderSidebar();
  restoreFocus(focus);
}

function renderTopbar() {
  const tab = state.view === 'local' || state.view === 'resolve' ? 'local' : 'prs';
  document.querySelectorAll('[data-tab]').forEach((a) => a.classList.toggle('on', a.dataset.tab === tab));
  $('#layout').classList.toggle('full', state.view === 'prs' || state.view === 'resolve');
  $('#mode').hidden = state.view !== 'local';
  syncSelection();

  const repo = state.repos.find((r) => r.id === state.repoId);
  const pr = inPr() ? state.data?.pr : null;
  $('#repo-title').innerHTML =
    (state.view === 'local' || state.view === 'resolve') && repo
      ? `<b>${esc(worktreeLabel(repo))}</b>${repo.branch ? ` · ${esc(repo.branch)}` : ''} <span class="hint">${esc(repo.path)}</span>`
      : pr
        ? `<b>${esc(pr.repo)}#${pr.number}</b> · ${esc(pr.title)}`
        : '';
  document.querySelectorAll('[data-action=mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === state.mode));

  renderPins();
  if (state.view === 'prs' || state.view === 'resolve' || (inPr() && !state.data?.pr)) {
    $('#review-slot').innerHTML = '';
    return;
  }
  const pending = state.data?.pendingReview;
  const pendingCount = pending ? state.data.threads.filter((t) => t.reviewId === pending.id).length : 0;
  const label = pending ? `Finish review <span class="count">${pendingCount}</span>` : 'Review changes';
  $('#review-slot').innerHTML =
    `<button class="btn ${pending ? 'primary' : ''}" data-action="review-toggle" ${state.repoId || inPr() ? '' : 'disabled'}>${label} ▾</button>` +
    (state.reviewOpen ? reviewPopover(pending, pendingCount) : '');
}

// ---------- pinned views ----------

async function loadPins() {
  try {
    state.pins = (await api('/api/pins')).pins ?? [];
  } catch (err) {
    toast(err.message);
  }
  renderPins();
}

/** The page as it is now, to pin. The address holds all of it; search and grouping are kept apart too, for the menu. */
function currentView() {
  const dash = state.view === 'prs';
  return {
    hash: dash ? (state.graph ? graphViewHash() : listHash()) : location.hash || '#prs',
    filter: dash ? filterText() : '',
    group: dash ? (state.graph ? graphGrouping() : state.prGroup) : null,
  };
}

/** A name for a new pin, from what the page shows. */
function viewName() {
  const filter = filterText().trim();
  const search = filter ? ` · "${filter}"` : '';
  if (state.view === 'prs' && state.graph?.depth === 0) {
    const refs = state.graph.refs.map(shortRef);
    return `${refs.length > 3 ? `${refs.length} pull requests: ${refs.slice(0, 3).join(', ')}…` : refs.join(', ')}${search}`;
  }
  if (state.view === 'prs' && state.graph) {
    return `Connected to ${state.graph.refs.map(shortRef).join(', ')}${state.graph.depth === 2 ? '' : ` · ${state.graph.depth} links`}${search}`;
  }
  if (state.view === 'prs') return `${state.prKind === 'review' ? 'Review requested' : 'Your pull requests'}${search}`;
  if (inPr()) return state.data?.pr ? `${shortRef(state.prRef)} · ${state.data.pr.title}` : shortRef(state.prRef);
  const repo = state.repos.find((r) => r.id === state.repoId);
  return repo ? worktreeLabel(repo) : 'Local changes';
}

/**
 * A pin's full address. Pins made before settings lived in the address kept the search and
 * grouping beside it; this puts them in.
 */
function pinHash(pin) {
  const p = new URLSearchParams(pin.hash.slice(1));
  if (!p.has('prs')) return pin.hash;
  return pin.hash + (pin.filter && !p.has('q') ? `&q=${enc(pin.filter)}` : '') + (pin.group && !p.has('group') ? `&group=${pin.group}` : '');
}

/** What a pin keeps besides its place, for the menu. */
function pinDetail(pin) {
  const p = new URLSearchParams(pinHash(pin).slice(1));
  const group = p.get('group');
  const sort = p.get('sort');
  return [
    p.get('q') && `search "${p.get('q')}"`,
    group && `grouped by ${{ repo: 'repository', distance: 'links away' }[group] ?? group}`,
    p.get('open') && 'open only',
    p.get('tag') && `${p.get('tag')} only`,
    sort && `sorted by ${sort.replace('-', ' ')}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

function renderPins() {
  const here = currentView();
  const pinnedHere = state.pins.find((p) => pinHash(p) === here.hash);
  const menu = !state.pinsOpen
    ? ''
    : `<div class="popover pins">
        <div class="row"><h3 class="grow">Pinned views</h3>
          ${pinnedHere ? `<span class="hint">This view is pinned</span>` : `<button class="btn small primary" data-action="pin-add">Pin this view</button>`}</div>
        ${state.pins.length ? '' : '<p class="hint">Nothing pinned yet. Pin a list with its search, a set of connected PRs, a PR or a worktree, and open it again from here.</p>'}
        ${state.pins
          .map((p) =>
            state.renamingPin === p.id
              ? `<div class="pin-row"><input class="pin-name" data-pin="${esc(p.id)}" value="${esc(p.name)}" maxlength="200" aria-label="Pin name" />
                  <button class="btn small primary" data-action="pin-rename-save" data-pin="${esc(p.id)}">Save</button></div>`
              : `<div class="pin-row ${p === pinnedHere ? 'here' : ''}">
                  <a href="${esc(p.hash)}" data-action="pin-open" data-pin="${esc(p.id)}"><span class="pin-title">${esc(p.name)}</span>${pinDetail(p) ? `<span class="hint">${esc(pinDetail(p))}</span>` : ''}</a>
                  <button class="icon" data-action="pin-update" data-pin="${esc(p.id)}" title="${p === pinnedHere ? 'This pin already shows this view' : 'Change this pin to the view on screen, keeping its name'}" ${p === pinnedHere ? 'disabled' : ''}>↻</button>
                  <button class="icon" data-action="pin-rename" data-pin="${esc(p.id)}" title="Rename">✎</button>
                  <button class="icon" data-action="pin-delete" data-pin="${esc(p.id)}" title="Remove this pin">✕</button></div>`,
          )
          .join('')}
      </div>`;
  $('#pins-slot').innerHTML =
    `<button class="btn ${pinnedHere ? 'pinned' : ''}" data-action="pins-toggle" aria-expanded="${state.pinsOpen}" title="${pinnedHere ? `Pinned as "${esc(pinnedHere.name)}"` : 'Pin this view, or open a pinned one'}">${pinnedHere ? '★' : '☆'} Pinned${state.pins.length ? ` <span class="count">${state.pins.length}</span>` : ''} ▾</button>` + menu;
  $('.pin-name')?.focus();
}

/** Open a pinned view. Its address carries the settings, which the route applies. */
function openPin(pin) {
  state.pinsOpen = false;
  const hash = pinHash(pin);
  if (location.hash === hash) applyRoute();
  else location.hash = hash;
}

async function pinAction(action, id) {
  try {
    if (action === 'pin-add') {
      const pin = await api('/api/pins', { name: viewName(), ...currentView() });
      state.pins.push(pin);
      state.renamingPin = pin.id; // offer to change the name straight away
      toast('Pinned. Rename it, or press Enter to keep the name.');
    } else if (action === 'pin-update') {
      const pin = state.pins.find((p) => p.id === id);
      Object.assign(pin, await api('/api/pins/update', { id, ...currentView() }));
      toast(`"${pin.name}" now opens this view`);
    } else if (action === 'pin-rename') {
      state.renamingPin = id;
    } else if (action === 'pin-rename-save') {
      const name = document.querySelector(`.pin-name[data-pin="${id}"]`)?.value.trim();
      if (name) Object.assign(state.pins.find((p) => p.id === id), await api('/api/pins/rename', { id, name }));
      state.renamingPin = null;
    } else if (action === 'pin-delete') {
      await api('/api/pins/delete', { id });
      state.pins = state.pins.filter((p) => p.id !== id);
    }
  } catch (err) {
    toast(err.message);
  }
  renderPins();
}

function reviewPopover(pending, count) {
  // GitHub refuses approve and request-changes on your own pull request.
  const ownPr = inPr() && state.data?.pr?.viewerDidAuthor;
  const stored = state.drafts['review-verdict'] ?? 'comment';
  const verdict = ownPr ? 'comment' : stored;
  const radio = (value, title, desc, disabled = false) => `
    <label class="${disabled ? 'disabled' : ''}"><input type="radio" name="verdict" value="${value}" data-draft="review-verdict" ${verdict === value ? 'checked' : ''} ${disabled ? 'disabled' : ''}/>
      <span>${title}<small>${desc}</small></span></label>`;
  return `
    <div class="popover">
      <h3>${pending ? `Finish your review (${count} pending comment${count === 1 ? '' : 's'})` : 'Review these changes'}</h3>
      ${inPr() ? `<div class="hint">Submitting posts this review to GitHub.</div>` : ''}
      <textarea data-draft="review-summary" placeholder="Leave a summary (optional)">${esc(state.drafts['review-summary'] ?? '')}</textarea>
      <div class="verdicts">
        ${radio('comment', 'Comment', 'General feedback without a verdict.')}
        ${radio('approve', 'Approve', ownPr ? 'GitHub does not allow approving your own pull request.' : 'Good to go.', ownPr)}
        ${radio('request_changes', 'Request changes', ownPr ? 'Not available on your own pull request.' : 'Feedback that must be addressed.', ownPr)}
      </div>
      <div class="row">
        ${pending ? `<button class="btn danger" data-action="review-discard">Discard review</button>` : ''}
        <span class="grow"></span>
        <button class="btn" data-action="review-toggle">Cancel</button>
        <button class="btn primary" data-action="review-submit">Submit review</button>
      </div>
    </div>`;
}

function renderSidebar() {
  if (state.view === 'prs' || state.view === 'resolve') return;
  const box = $('#repo-filter');
  const filter = inPr() ? state.fileFilter : state.repoFilter;
  box.placeholder = inPr() ? 'Filter files' : 'Filter repos';
  if (box.value !== filter) box.value = filter;
  // The box filters the section it belongs to, so it folds away with it.
  box.hidden = state.foldedSections.has(inPr() ? 'files' : 'repos');
  $('#repos').innerHTML = inPr() ? prBackLink() : renderRepoList(filter.toLowerCase());
  renderFileTree();
}

/** A sidebar section's heading, which folds and unfolds it. */
function sectionHead(section, label) {
  const folded = state.foldedSections.has(section);
  return `<button class="section-label" data-action="fold-section" data-section="${section}" aria-expanded="${!folded}"><span class="chev">${folded ? '▸' : '▾'}</span>${label}</button>`;
}

/** Back to where the PR was opened from: the connected view or the list. */
function prBackLink() {
  const graph = state.graph;
  return `<a class="side-item back" href="${esc(state.lastDashHash ?? listHash())}">← ${graph ? (graph.depth === 0 ? 'Selected' : 'Connected') : 'All'} pull requests</a>`;
}

/** Where a repo's main checkout is. Its worktrees share that checkout's .git, wherever they are on disk. */
const mainPath = (r) => r.commonDir.replace(/\/\.git$/, '');
const repoName = (r) => mainPath(r).split('/').pop();
const isLinked = (r) => r.path !== mainPath(r);
/** "albert-k8s" for a main checkout, "albert-k8s/some-fix" for one of its worktrees. */
const worktreeLabel = (r) => (isLinked(r) ? `${repoName(r)}/${r.name}` : r.name);

/** Repositories by name, each with its main checkout first and its worktrees nested below. */
function renderRepoList(filter) {
  const matches = (r) => !filter || `${worktreeLabel(r)} ${r.branch ?? ''}`.toLowerCase().includes(filter);
  const item = (r) => {
    const linked = isLinked(r);
    const counts =
      (r.open ? `<span class="count open" title="Open threads">${r.open}</span>` : '') +
      (r.addressed ? `<span class="count addressed" title="Addressed threads">${r.addressed}</span>` : '') +
      (r.changed ? `<span class="count" title="Changed files">${r.changed}</span>` : '');
    // Worktrees are usually named after their branch; only say the branch when it adds something.
    const branch = r.branch && !(linked && r.branch.split('/').pop() === r.name) ? r.branch : '';
    return `<button class="side-item ${linked ? 'worktree' : 'repo'} ${r.id === state.repoId ? 'on' : ''} ${r.changed || r.open ? '' : 'dim'}" data-action="repo" data-repo="${esc(r.id)}" title="${esc(`${worktreeLabel(r)}${r.branch ? `\non ${r.branch}` : ''}\n${r.path}`)}">
      <span class="name">${esc(r.name)} <span class="sub">${esc(branch)}</span></span>${counts}</button>`;
  };
  if (state.foldedSections.has('repos')) return sectionHead('repos', `Repositories <span class="hint">· ${state.repos.length}</span>`);
  return (
    sectionHead('repos', 'Repositories') +
    [...groupBy(state.repos, (r) => r.commonDir).values()]
      .map((group) => {
        const shown = group.filter(matches);
        if (!shown.length) return '';
        // A repo whose own checkout is filtered out still heads its worktrees.
        return (isLinked(shown[0]) ? `<div class="side-item repo dim">${esc(repoName(shown[0]))}</div>` : '') + shown.map(item).join('');
      })
      .join('')
  );
}

function renderFileTree() {
  const files = state.data ? fileEntries() : [];
  const viewedCount = files.filter((f) => isViewed(f)).length;
  const filter = inPr() ? state.fileFilter.trim().toLowerCase() : '';
  const shown = filter ? files.filter((f) => f.path.toLowerCase().includes(filter)) : files;
  $('#files').innerHTML = files.length
    ? sectionHead('files', `Files <span class="hint">· ${viewedCount}/${files.length} viewed</span>`) +
      (state.foldedSections.has('files') ? '' : shown.length ? renderTreeNode(compressTree(buildTree(shown)), 0) : '<p class="hint">No files match.</p>')
    : '';
}

/** Nest file entries under their directories. */
function buildTree(entries) {
  const root = { name: '', path: '', dirs: new Map(), files: [] };
  for (const entry of entries) {
    let node = root;
    for (const part of entry.path.split('/').slice(0, -1)) {
      if (!node.dirs.has(part)) {
        node.dirs.set(part, { name: part, path: node.path ? `${node.path}/${part}` : part, dirs: new Map(), files: [] });
      }
      node = node.dirs.get(part);
    }
    node.files.push(entry);
  }
  return root;
}

/** Merge chains of single-child directories into one row ("src/components"), as GitHub does. */
function compressTree(node) {
  for (const [key, child] of node.dirs) {
    let dir = child;
    while (dir.files.length === 0 && dir.dirs.size === 1) {
      const [only] = dir.dirs.values();
      dir = { ...only, name: `${dir.name}/${only.name}` };
    }
    node.dirs.set(key, compressTree(dir));
  }
  return node;
}

function renderTreeNode(node, depth) {
  const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
  const files = [...node.files].sort((a, b) => a.path.localeCompare(b.path));
  const pad = (d) => `style="padding-left: ${8 + d * 14}px"`;
  return (
    dirs
      .map((dir) => {
        const collapsed = !(inPr() && state.fileFilter.trim()) && state.collapsedDirs.has(dir.path);
        const open = countOpen(dir);
        return `<button class="side-item dir" data-action="toggle-dir" data-dir="${esc(dir.path)}" ${pad(depth)} title="${esc(dir.path)}">
            <span class="chev">${collapsed ? '▸' : '▾'}</span><span class="name">${esc(dir.name)}</span>
            ${open && collapsed ? `<span class="count open">${open}</span>` : ''}</button>` +
          (collapsed ? '' : renderTreeNode(dir, depth + 1));
      })
      .join('') +
    files
      .map((entry) => {
        const { path, diff, threads } = entry;
        const open = threads.filter((t) => t.status !== 'resolved').length;
        const { add, del } = diff ? lineStats(diff) : { add: 0, del: 0 };
        return `<button class="side-item file-item ${isViewed(entry) ? 'viewed' : ''}" data-action="jump" data-file="${esc(path)}" ${pad(depth)} title="${esc(path)}">
            <span class="chev"></span><span class="name">${esc(basename(path))}</span>
            ${open ? `<span class="count open">${open}</span>` : ''}
            ${add ? `<span class="stat-add">+${add}</span>` : ''}${del ? `<span class="stat-del">−${del}</span>` : ''}</button>`;
      })
      .join('')
  );
}

function countOpen(dir) {
  let n = dir.files.reduce((sum, f) => sum + f.threads.filter((t) => t.status !== 'resolved').length, 0);
  for (const child of dir.dirs.values()) n += countOpen(child);
  return n;
}

/** A file counts as viewed until its diff changes after being marked. */
function isViewed({ path, diff }) {
  return !!diff && state.viewed[`${scope()}:${path}`] === fingerprint(diff);
}

function isCollapsed(entry) {
  return isViewed(entry) ? !state.openedFiles.has(entry.path) : state.collapsedFiles.has(entry.path);
}

// Diffs above this many lines start unrendered behind a "Load diff" button, as on GitHub.
const LARGE_DIFF_LINES = 1500;

// Diff objects are replaced (never mutated) when the server reports a change,
// so per-object caches stay valid for as long as the object lives.
const fingerprints = new WeakMap();
function fingerprint(diff) {
  let fp = fingerprints.get(diff);
  if (fp === undefined) {
    let h = 0;
    const text = JSON.stringify(diff.hunks);
    for (let i = 0; i < text.length; i++) h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
    fp = String(h);
    fingerprints.set(diff, fp);
  }
  return fp;
}

function lineCount(diff) {
  return diff.hunks.reduce((n, h) => n + h.lines.length + 1, 0);
}

/** Height hint for offscreen sections, so the scrollbar and fast scrolling stay steady before a file is painted. */
function estimateHeight(entry, collapsed) {
  if (collapsed) return 40;
  const lines = entry.diff && !entry.diff.binary ? lineCount(entry.diff) : 0;
  const rendered = lines > LARGE_DIFF_LINES && !state.loadedFiles.has(entry.path) && entry.threads.length === 0 ? 2 : lines;
  return 40 + rendered * 20 + entry.threads.length * 180;
}

function setViewed(path, viewed) {
  const entry = fileEntries().find((f) => f.path === path);
  if (!entry?.diff) return;
  const key = `${scope()}:${path}`;
  if (viewed) state.viewed[key] = fingerprint(entry.diff);
  else delete state.viewed[key];
  state.openedFiles.delete(path);
  state.collapsedFiles.delete(path);
  storageSet('revu.viewed', JSON.stringify(state.viewed));
}

// Rendered file sections by path. A section is rebuilt only when its render key
// changes, so a click re-renders one file instead of the whole diff.
const fileCache = new Map();
let renderedView = '';

/** What viewed-file marks and the rendered diff belong to: a worktree id or "pr:owner/repo/number". */
function scope() {
  return inPr() ? `pr:${state.prRef}` : state.repoId;
}

function renderMain() {
  const main = $('#main');
  if (state.view === 'prs') {
    renderedView = 'prs';
    fileCache.clear();
    renderDashboard();
    return;
  }
  if (state.view === 'resolve') {
    renderedView = 'resolve';
    fileCache.clear();
    renderResolver(main);
    return;
  }
  if (state.view === 'local' && !state.repoId) {
    main.innerHTML = `<p class="empty">No git repositories found under the served directories.</p>`;
    fileCache.clear();
    return;
  }
  if (!state.data) {
    main.innerHTML = state.loadError ? `<p class="empty">${esc(state.loadError)}</p>` : `<p class="empty">Loading…</p>`;
    renderedView = '';
    fileCache.clear();
    return;
  }
  const view = `${scope()}:${state.mode}`;
  if (view !== renderedView || !$('#file-list')) {
    main.innerHTML = '<div id="main-head"></div><div id="file-list"></div>';
    fileCache.clear();
    renderedView = view;
  }

  const files = fileEntries();
  const hidden = permissionOnlyCount();
  const reviews = state.data.reviews.filter((r) => r.state === 'submitted' && (r.summary || r.verdict !== 'comment'));
  const reviewBar = reviews.length
    ? `<div class="reviews-bar">${reviews
        .slice(-5)
        .map(
          (r) => `<div class="review-card ${r.verdict}"><b>${esc(r.author)}</b> ${verdictText(r.verdict)} · <span class="hint">${inPr() ? '' : `${esc(r.id)} · `}${ago(r.submittedAt)}</span>${
            r.summary ? reviewSummary(r.summary) : ''
          }</div>`,
        )
        .join('')}</div>`
    : '';
  const hiddenNote = hidden ? ` · ${hidden} file${hidden === 1 ? '' : 's'} with only permission changes hidden` : '';
  const toolbar =
    files.length || hidden
      ? `<div class="toolbar"><span class="hint">${files.length} file${files.length === 1 ? '' : 's'}${hiddenNote}</span><span class="grow"></span>
        ${files.length ? `<button class="btn small" data-action="expand-all">Expand all</button>
        <button class="btn small" data-action="collapse-all">Collapse all</button>` : ''}</div>`
      : '';
  const head = (inPr() ? renderPrHeader(state.data.pr) : localBar()) + reviewBar + toolbar;
  if ($('#main-head').dataset.html !== head) {
    $('#main-head').innerHTML = head;
    $('#main-head').dataset.html = head;
    if (inPr()) renderPicker();
  }

  const list = $('#file-list');
  if (files.length === 0) {
    const what = hidden
      ? 'Only permission changes'
      : state.mode === 'base'
        ? `No changes against ${state.data?.base ?? 'the base'}`
        : `No ${state.mode === 'head' ? 'uncommitted' : 'unstaged'} changes`;
    list.innerHTML = inPr() ? `<p class="empty">This pull request changes no files.</p>` : `<p class="empty">${what} in this worktree.</p>`;
    fileCache.clear();
    return;
  }
  const wanted = files.map((entry) => {
    const key = fileRenderKey(entry);
    let hit = fileCache.get(entry.path);
    if (!hit || hit.key !== key) {
      const tpl = document.createElement('template');
      tpl.innerHTML = renderFile(entry).trim();
      const el = tpl.content.firstElementChild;
      if (hit?.el.isConnected) hit.el.replaceWith(el);
      hit = { key, el };
      fileCache.set(entry.path, hit);
    }
    return hit.el;
  });
  const keep = new Set(wanted);
  for (const child of [...list.children]) if (!keep.has(child)) child.remove();
  for (const path of fileCache.keys()) if (!files.some((f) => f.path === path)) fileCache.delete(path);
  let prev = null;
  for (const el of wanted) {
    const next = prev ? prev.nextSibling : list.firstChild;
    if (next !== el) list.insertBefore(el, next);
    prev = el;
  }
}

/** Everything a file section's HTML depends on; equal keys mean the existing section is reused. */
function fileRenderKey(entry) {
  const { path, diff, threads } = entry;
  const ids = new Set(threads.map((t) => t.id));
  const pick = (set) => [...set].filter((id) => ids.has(id));
  const c = state.composer;
  return JSON.stringify([
    diff ? fingerprint(diff) : null,
    threads,
    isCollapsed(entry),
    isViewed(entry),
    state.loadedFiles.has(path),
    c && c.file === path ? [c.line, c.side, [...state.suggesting]] : null,
    pick(state.openReplies),
    pick(state.expanded),
    currentMe().name,
  ]);
}

/** Files whose only change is the executable bit; vendored clones can have thousands. */
function isPermissionOnly(diff) {
  return diff.status === 'modified' && !diff.binary && diff.hunks.length === 0;
}

function permissionOnlyCount() {
  return state.data.files.filter(isPermissionOnly).length;
}

/** Files with a diff, plus files that only have threads left (e.g. after a commit). */
function fileEntries() {
  const { files, threads } = state.data;
  const byFile = groupBy(threads, (t) => t.file);
  const entries = files
    .filter((diff) => !isPermissionOnly(diff) || byFile.has(diff.path))
    .map((diff) => ({ path: diff.path, diff, threads: byFile.get(diff.path) ?? [] }));
  for (const [path, ts] of byFile) {
    if (!files.some((f) => f.path === path) && ts.some((t) => t.status !== 'resolved')) entries.push({ path, diff: null, threads: ts });
  }
  // Same order as the sidebar tree: directories before files at every level.
  return entries.sort((a, b) => treeCompare(a.path, b.path));
}

function treeCompare(a, b) {
  const pa = a.split('/');
  const pb = b.split('/');
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const aIsDir = i < pa.length - 1;
    const bIsDir = i < pb.length - 1;
    if (aIsDir !== bIsDir) return aIsDir ? -1 : 1;
    if (pa[i] !== pb[i]) return pa[i].localeCompare(pb[i]);
  }
  return pa.length - pb.length;
}

function renderFile(entry) {
  const { path, diff, threads } = entry;
  const collapsed = isCollapsed(entry);
  const viewed = isViewed(entry);
  const placed = new Set();
  let body = '';
  if (!collapsed) {
    const lines = diff ? lineCount(diff) : 0;
    if (diff && diff.binary) body = `<div class="note">Binary or too large to display.</div>`;
    else if (diff && lines > LARGE_DIFF_LINES && !state.loadedFiles.has(path) && threads.length === 0) {
      body = `<div class="note load"><button class="btn small" data-action="load-file" data-file="${esc(path)}">Load diff</button> ${lines.toLocaleString()} lines; large diffs are not rendered by default.</div>`;
    } else if (diff) body = renderTable(path, diff, threads, placed);
    const loose = threads.filter((t) => !placed.has(t.id));
    if (loose.length) {
      body =
        `<div class="note">${loose.length} thread${loose.length === 1 ? '' : 's'} on lines outside this diff</div>` +
        loose.map((t) => renderThread(t, { showSnippet: true })).join('') +
        body;
    }
  }
  const { add, del } = diff ? lineStats(diff) : { add: 0, del: 0 };
  return `
    <section class="file ${collapsed ? 'collapsed' : ''}" id="file-${cssId(path)}" data-anchor="${esc(path)}" style="contain-intrinsic-size: auto ${estimateHeight(entry, collapsed)}px">
      <div class="file-head" data-action="collapse" data-file="${esc(path)}" title="${collapsed ? 'Expand' : 'Collapse'}">
        <span class="chev">${collapsed ? '▸' : '▾'}</span>
        <span class="path">${esc(path)}${diff?.oldPath ? ` <span class="hint">← ${esc(diff.oldPath)}</span>` : ''}</span>
        ${diff ? `<span class="badge">${esc(diff.status)}</span>` : `<span class="badge">no changes</span>`}
        ${add ? `<span class="stat-add">+${add}</span>` : ''}${del ? `<span class="stat-del">−${del}</span>` : ''}
        ${diff ? `<label class="viewed-box ${viewed ? 'on' : ''}" data-action="viewed" data-file="${esc(path)}"><input type="checkbox" ${viewed ? 'checked' : ''} tabindex="-1"/> Viewed</label>` : ''}
      </div>
      ${body}
    </section>`;
}

function renderTable(path, diff, threads, placed) {
  const lang = langFor(path);
  const rows = [];
  for (const hunk of diff.hunks) {
    rows.push(`<tr class="hunk"><td colspan="3">${esc(hunk.header)}</td></tr>`);
    for (const l of hunk.lines) {
      const side = l.kind === 'del' ? 'old' : 'new';
      const line = side === 'old' ? l.oldLine : l.newLine;
      rows.push(`<tr class="line ${l.kind}" data-anchor="${esc(`${path}|${side}|${line}`)}">
        <td class="num">${l.oldLine ?? ''}</td>
        <td class="num">${l.newLine ?? ''}${commentable(side) ? `<button class="add-btn" data-action="compose" data-file="${esc(path)}" data-line="${line}" data-side="${side}" title="Comment on this line">+</button>` : ''}</td>
        <td class="code">${highlight(l.text, lang)}</td></tr>`);
      const here = threads.filter(
        (t) => !placed.has(t.id) && t.location.line === line && t.anchor.side === side && (side === 'old' || l.kind !== 'del'),
      );
      here.forEach((t) => placed.add(t.id));
      const composerHere = state.composer && state.composer.file === path && state.composer.line === line && state.composer.side === side;
      if (here.length || composerHere) {
        rows.push(`<tr class="extra"><td colspan="3">${here.map((t) => renderThread(t)).join('')}${composerHere ? renderComposer(l.text) : ''}</td></tr>`);
      }
    }
  }
  return `<table class="diff"><colgroup><col class="num"/><col class="num"/><col/></colgroup>${rows.join('')}</table>`;
}

function renderComposer(lineText) {
  const c = state.composer;
  const key = `compose:${c.file}:${c.side}:${c.line}`;
  const suggesting = state.suggesting.has(key);
  const pending = state.data.pendingReview;
  return `
    <div class="composer">
      <textarea data-draft="${esc(key)}" placeholder="Leave a comment">${esc(state.drafts[key] ?? '')}</textarea>
      ${
        suggesting
          ? `<div class="hint">Suggested replacement for line ${c.line}:</div>
             <textarea class="code" data-draft="${esc(key)}:suggestion">${esc(state.drafts[`${key}:suggestion`] ?? lineText)}</textarea>`
          : ''
      }
      <div class="row">
        ${c.side === 'new' ? `<button class="btn" data-action="toggle-suggest" data-key="${esc(key)}">${suggesting ? 'Remove suggestion' : '± Suggest change'}</button>` : ''}
        <span class="grow"></span>
        <button class="btn" data-action="compose-cancel">Cancel</button>
        ${
          // GitHub allows one pending review per person; while it exists, new comments join it.
          inPr() && pending ? '' : `<button class="btn" data-action="compose-submit" data-mode="single" ${inPr() ? 'title="Posts to GitHub now"' : ''}>Add single comment</button>`
        }
        <button class="btn primary" data-action="compose-submit" data-mode="review">${pending ? 'Add review comment' : 'Start a review'}</button>
      </div>
    </div>`;
}

function renderThread(t, { showSnippet = false } = {}) {
  const folded = t.status === 'resolved' && !state.expanded.has(t.id);
  const first = t.messages[0];
  const pills =
    `<span class="pill ${t.status}">${t.status}</span>` +
    (t.pending ? `<span class="pill pending">pending</span>` : '') +
    (t.location.outdated ? `<span class="pill outdated">outdated</span>` : '');
  const where = t.location.line ? `line ${t.location.line}` : 'line removed';
  // GitHub node ids are long and meaningless to a reader; revu's own ids (t_0003) are worth showing.
  const label = inPr() ? '' : `${t.id} · `;
  if (folded) {
    return `<div class="thread folded" data-action="expand" data-thread="${t.id}" data-anchor="${t.id}">
      <div class="thread-head">${pills}<span class="grow"><b>${esc(first.author)}</b>: ${esc(first.body)}</span><span>${label}resolved by ${esc(t.resolvedBy ?? '?')} · show</span></div></div>`;
  }

  const lineText = t.snippet && t.location.line
    ? t.snippet.lines[t.location.line - t.snippet.start]
    : inPr() && !t.location.outdated
      ? t.anchor.text
      : null;
  const messages = t.messages
    .map(
      (m) => `
      <div class="msg">
        <div class="msg-head"><b>${esc(m.author)}</b>${m.authorKind === 'agent' ? `<span class="agent-tag">${inPr() ? 'bot' : 'agent'}</span>` : ''} · ${ago(m.at)}${inPr() ? '' : ` · ${m.id}`}</div>
        <div class="msg-body">${md(m.body)}</div>
        ${m.suggestion !== null ? renderSuggestion(t, m, lineText) : ''}
      </div>`,
    )
    .join('');

  const snippet =
    showSnippet || t.location.outdated
      ? `<div class="outdated-snippet">${t.location.outdated ? `Originally on line ${t.anchor.line}: ` : ''}${esc(t.anchor.text)}</div>`
      : '';

  const viewer = currentMe();
  const isAuthor = t.author === viewer.name;
  const canResolve = isAuthor || viewer.kind === 'human';
  const statusButtons = inPr() ? prStatusButtons(t) : [
    t.status !== 'resolved' && canResolve ? `<button class="btn" data-action="status" data-thread="${t.id}" data-status="resolved">Resolve</button>` : '',
    t.status === 'open' && !isAuthor ? `<button class="btn" data-action="status" data-thread="${t.id}" data-status="addressed">Mark addressed</button>` : '',
    t.status !== 'open' ? `<button class="btn" data-action="status" data-thread="${t.id}" data-status="open">Reopen</button>` : '',
    isAuthor && t.messages.length === 1 ? `<button class="btn danger" data-action="delete" data-thread="${t.id}">Delete</button>` : '',
    t.status === 'resolved' ? `<button class="btn" data-action="expand" data-thread="${t.id}">Hide</button>` : '',
  ].join('');

  const key = `reply:${t.id}`;
  const replying = state.openReplies.has(t.id);
  const reply = t.pending
    ? `<div class="hint">Pending: visible to others once you submit your review.</div><div class="row">${statusButtons}</div>`
    : inPr() && !t.viewerCanReply
      ? `<div class="row">${statusButtons}</div>`
    : replying
      ? `<textarea data-draft="${esc(key)}" placeholder="${inPr() ? 'Reply (posts to GitHub now)' : 'Reply'}">${esc(state.drafts[key] ?? '')}</textarea>
         <div class="row">${statusButtons}<span class="grow"></span>
           ${!inPr() && !isAuthor && t.status === 'open' ? `<label class="check"><input type="checkbox" data-draft="${esc(key)}:addressed" ${state.drafts[`${key}:addressed`] ? 'checked' : ''}/> Mark addressed</label>` : ''}
           <button class="btn" data-action="reply-cancel" data-thread="${t.id}">Cancel</button>
           <button class="btn primary" data-action="reply" data-thread="${t.id}">Reply</button></div>`
      : `<button class="reply-stub" data-action="reply-open" data-thread="${t.id}">Reply…</button><div class="row">${statusButtons}</div>`;

  return `
    <div class="thread" id="thread-${t.id}" data-anchor="${t.id}">
      <div class="thread-head">${pills}<span class="grow">${label}${where}${t.reviewId && !inPr() ? ` · ${t.reviewId}` : ''}</span></div>
      ${snippet}${messages}
      <div class="thread-foot">${reply}</div>
    </div>`;
}

/** GitHub threads have no "addressed" state: only resolve and unresolve, as GitHub allows. */
function prStatusButtons(t) {
  return [
    t.viewerCanResolve && t.status !== 'resolved' ? `<button class="btn" data-action="status" data-thread="${t.id}" data-status="resolved">Resolve conversation</button>` : '',
    t.viewerCanUnresolve && t.status === 'resolved' ? `<button class="btn" data-action="status" data-thread="${t.id}" data-status="open">Unresolve</button>` : '',
    t.status === 'resolved' ? `<button class="btn" data-action="expand" data-thread="${t.id}">Hide</button>` : '',
  ].join('');
}

/** The identity threads are judged against: the GitHub login in PR view, revu's --as name otherwise. */
function currentMe() {
  return (inPr() ? state.data?.me : null) ?? state.me ?? { name: '', kind: 'human' };
}

function renderSuggestion(t, m, lineText) {
  // Applying a suggestion on a pull request means committing to its branch; that stays on GitHub.
  const canApply = !inPr() && t.anchor.side === 'new' && !t.location.outdated && t.location.line;
  const note = inPr() ? '' : '<span class="hint">outdated</span>';
  return `
    <div class="suggestion">
      <div class="suggestion-head"><span>Suggested change</span>
        ${canApply ? `<button class="btn blue" data-action="apply" data-thread="${t.id}" data-message="${m.id}">Apply suggestion</button>` : note}</div>
      ${lineText !== null ? `<pre class="old">${esc(lineText)}</pre>` : ''}
      <pre class="new">${esc(m.suggestion)}</pre>
    </div>`;
}

// ---------- pull request dashboard ----------

const PR_KINDS = [
  { kind: 'authored', label: 'Your pull requests' },
  { kind: 'review', label: 'Review requested' },
];

const PR_TAGS = [
  { tag: 'all', label: 'All', title: 'Every PR asking for your review, except code-gen' },
  { tag: 'migration', label: 'Migrations', title: 'Changes a Django migration (migrations/NNNN_*.py)' },
  {
    tag: 'replication',
    label: 'Replication',
    title: 'Touches replication/ or albert_pgreplicator, is a hand-written Looker or dbt change, or asks codeowners-replication',
  },
];

const PR_GROUPS = [
  { group: 'repo', label: 'Repository' },
  { group: 'branch', label: 'Branch', title: 'Put PRs with the same branch name together, across repositories' },
  { group: 'none', label: 'None' },
];

const PR_COLUMNS = [
  { key: 'title', label: 'Pull request' },
  { key: 'repo', label: 'Repository', ungrouped: true },
  { key: 'created', label: 'Opened' },
  { key: 'activity', label: 'Last activity' },
  { key: 'review', label: 'Approval' },
  { key: 'tagged', label: 'Tagged' },
  { key: 'checks', label: 'Checks' },
];

// Higher sorts first when descending: approved, then waiting, then blocked.
const REVIEW_RANK = { approved: 4, commented: 3, review_required: 2, none: 1, changes_requested: 0 };
const CHECK_RANK = { success: 3, pending: 2, failure: 1, none: 0 };

const PR_SORT_VALUES = {
  title: (p) => p.title.toLowerCase(),
  repo: (p) => p.repo.toLowerCase(),
  created: (p) => p.createdAt,
  activity: (p) => p.lastActivity.at,
  review: (p) => REVIEW_RANK[p.review] * 100 + p.approvers.length,
  tagged: (p) => p.requested.length,
  checks: (p) => CHECK_RANK[p.checks ?? 'none'],
};

/** Toolbar built once so the filter box keeps focus; tabs, status and table update in place. */
function renderDashboard() {
  if (state.view !== 'prs') return;
  if (!$('#dash')) {
    $('#main').innerHTML = `
      <div id="dash" class="dash">
        <div class="dash-bar">
          <div id="dash-tabs" class="seg"></div>
          <div id="dash-tags" class="seg"></div>
          <input id="pr-filter" class="filter" placeholder="Search titles, descriptions, comments, files, people…" autocomplete="off" />
          <span class="hint">Group by</span>
          <div id="dash-group" class="seg"></div>
          <span class="grow"></span>
          <span id="dash-status" class="hint"></span>
          <button class="btn small" data-action="pr-refresh">Refresh</button>
        </div>
        <div id="dash-graph"></div>
        <div id="dash-table"></div>
      </div>`;
  }
  const graph = state.graph;
  const list = graph ? graph.data : state.prLists[state.prKind];
  if ($('#pr-filter').value !== filterText()) $('#pr-filter').value = filterText();
  $('#dash-tabs').innerHTML = PR_KINDS.map(({ kind, label }) => {
    const total = state.prLists[kind]?.total;
    return `<button class="${!graph && kind === state.prKind ? 'on' : ''}" data-action="pr-kind" data-kind="${kind}">${label}${total !== undefined ? ` <span class="count">${total}</span>` : ''}</button>`;
  }).join('');
  const reviewing = !graph && state.prKind === 'review';
  $('#dash-tags').hidden = !reviewing || !list;
  if (reviewing && list) {
    const count = (tag) => list.items.filter((p) => tag === 'all' || p.tags.includes(tag)).length;
    $('#dash-tags').innerHTML = PR_TAGS.map(
      ({ tag, label, title }) =>
        `<button class="${tag === state.prTag ? 'on' : ''}" data-action="pr-tag" data-tag="${tag}" title="${esc(title)}">${label} <span class="count">${count(tag)}</span></button>`,
    ).join('');
  }
  const groups = graph?.depth === 0 ? PR_GROUPS : graph ? [{ group: 'distance', label: 'Links away', title: 'How many links each PR is from the ones you started with' }, ...PR_GROUPS] : PR_GROUPS;
  const grouping = graph ? graphGrouping() : state.prGroup;
  $('#dash-group').innerHTML = groups.map(
    ({ group, label, title }) => `<button class="${group === grouping ? 'on' : ''}" data-action="pr-group" data-group="${group}" title="${esc(title ?? '')}">${label}</button>`,
  ).join('');
  $('#dash-graph').innerHTML = graph ? graphBar(graph) : '';
  if (list) searchText(list);
  $('#dash-status').textContent = graph?.loading ? 'Following links on GitHub…' : !graph && state.prLoading ? 'Loading from GitHub…' : list ? `Updated ${relTime(list.fetchedAt)}` : '';
  $('#dash-table').innerHTML = !list
    ? `<p class="empty">${esc((graph ? graph.error : state.prError) ?? (graph ? 'Finding connected pull requests. This takes a few seconds…' : 'Loading pull requests from GitHub…'))}</p>`
    : prTable(list);
  syncSelection();
}

// ---------- selecting pull requests ----------

/** Update the checkboxes and the selection bar in place, so a click keeps focus and scroll. */
function syncSelection() {
  for (const box of document.querySelectorAll('[data-action=pr-select]')) {
    box.checked = state.selected.has(box.dataset.ref);
    box.closest('tr').classList.toggle('selected', box.checked);
  }
  for (const box of document.querySelectorAll('[data-action=pr-select-all]')) {
    const refs = refsUnder(box);
    const on = refs.filter((r) => state.selected.has(r)).length;
    box.checked = on > 0 && on === refs.length;
    box.indeterminate = on > 0 && on < refs.length;
  }
  $('#dash-select').hidden = state.view !== 'prs' || state.selected.size === 0;
  $('#select-count').textContent = `${state.selected.size} selected`;
}

/** The PRs a header checkbox covers: its group's, or the whole table's. */
function refsUnder(box) {
  return [...box.closest('tbody, table').querySelectorAll('[data-action=pr-select]')].map((b) => b.dataset.ref);
}

const selectAllBox = (label) => `<input type="checkbox" data-action="pr-select-all" aria-label="${esc(label)}" title="${esc(label)}" />`;

/** Every PR loaded so far, by ref. */
function loadedPrs() {
  const lists = [...Object.values(state.prLists), state.graph?.data].filter(Boolean);
  return new Map(lists.flatMap((l) => l.items).map((p) => [p.ref, p]));
}

const prUrl = (ref) => `https://github.com/${ref.replace(/\/(\d+)$/, '/pull/$1')}`;

/** navigator.clipboard only exists on https and localhost; revu is usually opened over plain http. */
async function copyText(text) {
  if (navigator.clipboard) return navigator.clipboard.writeText(text);
  const el = document.createElement('textarea');
  el.value = text;
  el.style.cssText = 'position:fixed;opacity:0';
  document.body.append(el);
  el.select();
  const ok = document.execCommand('copy');
  el.remove();
  if (!ok) throw new Error('The browser did not allow copying');
}

// ---------- connected pull requests ----------

const shortRef = (ref) => ref.replace(/^[^/]+\//, '').replace(/\/(\d+)$/, '#$1');
const refLinks = (refs, max = 4) =>
  refs.slice(0, max).map((r) => `<a href="#pr=${esc(r)}">${esc(shortRef(r))}</a>`).join(', ') +
  (refs.length > max ? ` <span title="${esc(refs.slice(max).map(shortRef).join('\n'))}">and ${refs.length - max} more</span>` : '');

/** What the connected view started from, and what it left out. */
function graphBar({ refs, depth, data, loading }) {
  if (depth === 0) {
    const closed = data?.items.filter((p) => p.state !== 'OPEN').length;
    const missing = data ? refs.length - data.items.length : 0;
    return `<div class="graph-bar"><div class="row"><a href="${esc(listHash())}">← Back to the list</a>
      <span class="grow">Only the ${refs.length} pull request${refs.length === 1 ? '' : 's'} you chose${missing ? ` (${missing} no longer found)` : ''} · pin it from ☆ Pinned to come back to it</span>
      ${closed ? `<label class="check"><input type="checkbox" data-action="graph-open-only" ${state.graphOpenOnly ? 'checked' : ''} /> Open only (${closed} merged or closed)</label>` : ''}
      <a class="btn small" href="${esc(graphHash(refs, 2))}">Show connected PRs</a></div></div>`;
  }
  const closed = data?.items.filter((p) => p.state !== 'OPEN').length;
  const notes = [
    ...(data?.hubs ?? []).map((h) => `${refLinks([h.ref])} has ${h.links} links, so they were not followed. Select it and show its connected PRs to see them.`),
    data?.truncated ? `Stopped at ${data.items.length} pull requests.` : '',
  ].filter(Boolean);
  return `<div class="graph-bar">
    <div class="row"><a href="${esc(listHash())}">← Back to the list</a>
      <span class="grow">Connected to ${refLinks(refs, 6)}</span>
      <span class="hint">Links away</span>
      <div class="seg" title="How many links to follow from the selected PRs">${GRAPH_DEPTHS.map(
        (n) => `<button class="${n === depth ? 'on' : ''}" data-action="graph-depth" data-depth="${n}" ${loading ? 'disabled' : ''}>${n}</button>`,
      ).join('')}</div>
      ${closed ? `<label class="check"><input type="checkbox" data-action="graph-open-only" ${state.graphOpenOnly ? 'checked' : ''} /> Open only (${closed} merged or closed)</label>` : ''}</div>
    ${notes.map((n) => `<div class="hint">${n}</div>`).join('')}</div>`;
}

/** Why a PR is in the connected view. */
function connections(p, { edges, items }) {
  const parts = [];
  const places = new Map();
  for (const e of edges) if (e.kind === 'mention' && e.from === p.ref) places.set(e.places.join(' and '), [...(places.get(e.places.join(' and ')) ?? []), e.to]);
  for (const [where, refs] of places) parts.push(`mentions ${refLinks(refs)}${where ? ` in ${where}` : ''}`);
  const by = edges.filter((e) => e.kind === 'mention' && e.to === p.ref).map((e) => e.from);
  if (by.length) parts.push(`mentioned by ${refLinks(by)}`);
  if (edges.some((e) => e.kind === 'branch' && (e.from === p.ref || e.to === p.ref))) {
    parts.push(`same branch as ${refLinks(items.filter((q) => q !== p && q.headRefName === p.headRefName).map((q) => q.ref))}`);
  }
  return parts.length ? `<div class="hint links">↔ ${parts.join(' · ')}</div>` : '';
}

// ---------- searching pull requests ----------

/**
 * The words of a search, lower case; "quoted words" stay together. Every one has to be
 * somewhere in the PR. A pasted GitHub link finds that PR.
 */
function searchTerms(filter) {
  return [...filter.toLowerCase().matchAll(/"([^"]+)"?|[^\s"]+/g)]
    .map((m) => (m[1] ?? m[0]).trim().replace(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+).*$/, '$1#$2'))
    .filter(Boolean);
}

/** What a row already shows, so it can be searched without asking the server. */
function rowText(p) {
  return [
    p.title, `${p.repo}#${p.number}`, p.headRefName, p.baseRefName, p.author, p.lastActivity.actor,
    ...p.requested, ...p.assignees, ...p.reviewers.map((r) => r.login), ...p.tags,
    p.isDraft ? 'draft' : '', p.conflicts ? 'conflicts' : '', (p.state ?? '').toLowerCase(),
  ].join('\n').toLowerCase();
}

/** Ask the server which listed PRs have the terms in their text. Rows matching on their own show meanwhile. */
function searchText(list) {
  const filter = filterText().trim();
  // One letter matches nearly every text.
  const terms = searchTerms(filter).filter((t) => t.length > 1);
  if (!terms.length) {
    state.prSearch = null;
    return;
  }
  const key = JSON.stringify([terms, list.kind, list.fetchedAt]);
  const last = state.prSearch;
  if (last?.key === key) return;
  // A refreshed list keeps the old hits on screen until the new ones arrive.
  const search = { key, terms, hits: last && last.terms.join('\n') === terms.join('\n') ? last.hits : {}, loading: true, error: null };
  state.prSearch = search;
  setTimeout(async () => {
    if (state.prSearch !== search) return; // typed on
    try {
      const prs = list.items.map(({ ref, updatedAt }) => ({ ref, updatedAt }));
      search.hits = (await api('/api/prs/search', { prs, terms })).hits;
    } catch (err) {
      search.error = err.message;
    }
    search.loading = false;
    if (state.prSearch === search) renderDashboard();
  }, 200);
}

/** Text hits for the terms a row does not show itself, or null when some term is nowhere in the PR. */
function matchPr(p, terms) {
  const shown = rowText(p);
  const hits = [];
  for (const term of terms) {
    if (shown.includes(term)) continue;
    const hit = state.prSearch?.hits[p.ref]?.find((h) => state.prSearch.terms[h.term] === term);
    if (!hit) return null;
    hits.push({ ...hit, text: term });
  }
  return hits;
}

function hitLine({ where, snippet, text }) {
  const at = snippet.toLowerCase().indexOf(text);
  return `<div class="hint hit">${esc(where)}: ${esc(snippet.slice(0, at))}<mark>${esc(snippet.slice(at, at + text.length))}</mark>${esc(snippet.slice(at + text.length))}</div>`;
}

/** What is narrowing the list: the search, the tag, Open only, or a mix. */
function hiddenBy(list) {
  const why = [
    filterText().trim() && 'the search',
    list.kind === 'review' && state.prTag !== 'all' && `the ${state.prTag} tag`,
    list.kind === 'graph' && state.graphOpenOnly && 'Open only',
  ].filter(Boolean);
  return why.length > 1 ? `${why.slice(0, -1).join(', ')} and ${why.at(-1)}` : why[0] ?? 'the filters';
}

function prTable(list) {
  const graph = list.kind === 'graph' ? list : null;
  const grouping = graph ? graphGrouping() : state.prGroup;
  const terms = searchTerms(filterText());
  const matches = new Map(list.items.map((p) => [p.ref, matchPr(p, terms)]));
  const me = list.viewer;
  const tag = list.kind === 'review' ? state.prTag : 'all';
  const rows = list.items.filter(
    (p) =>
      !(graph && state.graphOpenOnly && p.state !== 'OPEN') &&
      (tag === 'all' || p.tags.includes(tag)) &&
      matches.get(p.ref),
  );
  const reviewing = list.kind === 'review';
  const codegen = list.codegen?.count
    ? ` · ${list.codegen.count} code-gen PRs left out (<a href="${esc(list.codegen.url)}" target="_blank" rel="noopener">see them on GitHub ↗</a>)`
    : '';
  if (rows.length === 0) {
    const why = state.prSearch?.loading ? 'Searching descriptions, comments, files…' : list.partial ? 'No match yet. Still loading older pull requests…' : graph && !list.items.length ? 'GitHub has no such pull request.' : list.items.length ? `No pull requests match.${filterText().trim() ? ' <button class="btn small" data-action="pr-filter-clear">Clear search</button>' : ''}` : reviewing ? 'Nobody is waiting on your review.' : 'You have no open pull requests.';
    return `<p class="empty">${why}</p>${codegen ? `<p class="hint dash-count">${codegen.slice(3)}</p>` : ''}`;
  }

  const { key, dir } = state.prSort;
  const value = PR_SORT_VALUES[key] ?? PR_SORT_VALUES.activity;
  const sign = dir === 'asc' ? 1 : -1;
  rows.sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    return (va < vb ? -1 : va > vb ? 1 : 0) * sign || b.lastActivity.at.localeCompare(a.lastActivity.at);
  });

  const columns = PR_COLUMNS.filter((c) => !(c.ungrouped && grouping === 'repo'));
  const span = columns.length + (reviewing ? 2 : 1);
  const head = `<tr><th class="pick"><label>${selectAllBox('Select every PR shown')}</label></th>${columns
    .map((c) => {
      const on = c.key === key;
      return `<th class="${on ? 'sorted' : ''}"><button data-action="pr-sort" data-key="${c.key}">${c.label}${on ? (dir === 'asc' ? ' ▲' : ' ▼') : ''}</button></th>`;
    })
    .join('')}${reviewing ? '<th></th>' : ''}</tr>`;

  const row = (p) => prRow(p, { me, showRepo: grouping !== 'repo', reviewing, graph, hits: matches.get(p.ref) });
  const group = (label, prs, title) =>
    `<tbody><tr class="group"><td class="pick"><label>${selectAllBox(title)}</label></td><td colspan="${span - 1}">${label}</td></tr>${prs.map(row).join('')}</tbody>`;
  let body;
  if (grouping === 'distance') {
    body = [...groupBy(rows, (p) => graph.distances[p.ref])]
      .sort(([a], [b]) => a - b)
      .map(([n, prs]) => {
        const label = ['Immediate', 'One link away', 'Two links away', 'Three links away'][n];
        return group(`<b>${label}</b> <span class="hint">${prs.length}${n === 0 ? ' · what you selected' : ''}</span>`, prs, `Select every PR under "${label}"`);
      })
      .join('');
  } else if (grouping === 'branch') {
    // Most branches have one PR; those share a group at the end instead of a header each.
    const groups = [...groupBy(rows, (p) => p.headRefName)];
    const single = groups.filter(([, prs]) => prs.length === 1).flatMap(([, prs]) => prs);
    body = groups
      .filter(([, prs]) => prs.length > 1)
      .map(([branch, prs]) => group(`<b class="branch">${esc(branch)}</b> <span class="hint">${prs.length} pull requests</span>`, prs, `Select every PR on ${branch}`))
      .join('');
    if (single.length) body += group(`<b>Only PR on its branch</b> <span class="hint">${single.length}</span>`, single, 'Select these PRs');
  } else if (grouping === 'repo') {
    // Groups appear in the order of their best row, so "by repository, then by date" falls out of the sort.
    body = [...groupBy(rows, (p) => p.repo)]
      .map(
        ([repo, prs]) =>
          group(`<b>${esc(repo)}</b> <span class="hint">${prs.length} ${graph ? (graph.depth === 0 ? 'selected' : 'connected') : list.partial ? 'loaded so far' : 'open'}</span>${reviewing ? allPrsSwitch(list, repo) : ''}`, prs, `Select every PR in ${repo}`),
      )
      .join('');
  } else {
    body = `<tbody>${rows.map(row).join('')}</tbody>`;
  }

  const capped = list.partial
    ? ` · loading the rest of ${list.total}…`
    : list.total > list.items.length
      ? ` · GitHub only lists the newest ${list.items.length} of ${list.total}`
      : '';
  const searching = state.prSearch?.loading ? ' · searching descriptions, comments, files…' : state.prSearch?.error ? ` · could not search text: ${esc(state.prSearch.error)}` : '';
  const hidden = list.items.length - rows.length;
  const shown = hidden
    ? `${rows.length} of ${list.items.length} pull requests · <b>${hidden} hidden</b> by ${hiddenBy(list)}${filterText().trim() ? ' <button class="btn small" data-action="pr-filter-clear">Clear search</button>' : ''}`
    : `${rows.length} pull requests`;
  return `<div class="hint dash-count">${shown}${searching}${capped}${codegen}</div>
    <table class="prs"><thead>${head}</thead>${body}</table>`;
}

/** Switch on a repo header: list every open PR in the repo, not only the ones you are asked to review. */
function allPrsSwitch(list, repo) {
  const on = (list.allPrRepos ?? []).includes(repo);
  const title = on ? 'Showing every open PR in this repo. Turn off to show only PRs you are asked to review.' : 'Also show open PRs in this repo that you are not asked to review';
  return `<label class="all-prs ${on ? 'on' : ''}" title="${esc(title)}"><input type="checkbox" data-action="pr-all-repo" data-repo="${esc(repo)}" ${on ? 'checked' : ''} ${state.busy ? 'disabled' : ''} /> All PRs</label>`;
}

function prRow(p, { me, showRepo, reviewing, graph, hits }) {
  const label = `${p.repo}#${p.number}`;
  const stale = Date.now() - new Date(p.lastActivity.at).getTime() > 7 * 86400_000;
  const closed = p.state && p.state !== 'OPEN' ? ` <span class="badge ${p.state.toLowerCase()}">${p.state.toLowerCase()}</span>` : '';
  return `<tr class="pr-row">
    <td class="pick"><label><input type="checkbox" data-action="pr-select" data-ref="${esc(p.ref)}" aria-label="Select ${esc(label)}" /></label></td>
    <td class="pr-title">
      <a href="#pr=${esc(p.ref)}">${esc(p.title)}</a>${graph?.depth && graph.starts.includes(p.ref) ? ' <span class="badge" title="The connected PRs were found from this one">start</span>' : ''}${closed}${p.isDraft ? ' <span class="badge">draft</span>' : ''}${p.conflicts ? ' <span class="badge conflicts" title="GitHub cannot merge it into its base cleanly">conflicts</span>' : ''}${p.untagged ? ' <span class="badge" title="Listed because its repo shows all PRs; you are not asked to review it">not tagged</span>' : ''}${p.tags.map((t) => ` <span class="tag ${t}">${t}</span>`).join('')}
      <div class="hint">#${p.number}${reviewing || graph ? ` by ${esc(person(p.author, me))}` : ''} · <span class="branch">${esc(p.headRefName)}</span> → ${esc(p.baseRefName)}
        · <span class="stat-add">+${p.additions}</span> <span class="stat-del">−${p.deletions}</span>
        · <a href="${esc(p.url)}" target="_blank" rel="noopener">GitHub ↗</a></div>
      ${hits.map(hitLine).join('')}
      ${graph ? connections(p, graph) : ''}
    </td>
    ${showRepo ? `<td class="repo-cell">${esc(p.repo.replace(/^[^/]+\//, ""))}<div class="hint">${esc(p.repo.split("/")[0])}</div></td>` : ''}
    <td class="nowrap" title="${esc(fullDate(p.createdAt))}">${relTime(p.createdAt)}</td>
    <td class="nowrap ${stale ? 'stale' : ''}" title="${esc(fullDate(p.lastActivity.at))}">${relTime(p.lastActivity.at)}
      <div class="hint">${esc(person(p.lastActivity.actor, me))} ${esc(p.lastActivity.what)}</div></td>
    <td class="nowrap">${reviewCell(p, me)}</td>
    <td>${taggedCell(p, me)}</td>
    <td class="nowrap">${checksCell(p.checks)}</td>
    ${reviewing ? `<td><button class="btn small" data-action="pr-approve" data-pr="${esc(p.ref)}" data-label="${esc(label)}">Approve</button></td>` : ''}
  </tr>`;
}

const REVIEW_LABELS = {
  approved: '✓ Approved',
  changes_requested: '✗ Changes requested',
  review_required: 'Review required',
  commented: 'Commented',
  none: 'No reviews',
};

function reviewLabel(review) {
  return `<span class="rv ${review}">${REVIEW_LABELS[review] ?? esc(review)}</span>`;
}

function reviewCell(p, me) {
  const names = (list) => list.map((n) => person(n, me)).join(', ');
  const count = p.approvers.length;
  const by =
    p.review === 'changes_requested' ? names(p.changesRequestedBy)
    : count ? `${p.review === 'approved' ? '' : `${count} approval${count === 1 ? '' : 's'}: `}${names(p.approvers)}`
    : p.review === 'commented' ? names(p.reviewers.map((r) => r.login))
    : '';
  return `${reviewLabel(p.review)}${by ? `<div class="hint">${esc(by)}</div>` : ''}`;
}

/** Reviewers asked for and still pending. Nobody asked and nobody reviewed means nobody will look. */
function taggedCell(p, me) {
  const tip = [
    p.requested.length ? `Review requested: ${p.requested.join(', ')}` : 'No pending review requests',
    p.assignees.length ? `Assignees: ${p.assignees.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  if (!p.requested.length && p.state && p.state !== 'OPEN') return '<span class="hint">—</span>';
  if (!p.requested.length) {
    return `<span class="${p.reviewers.length ? 'hint' : 'warn'}" title="${esc(tip)}">${p.reviewers.length ? '—' : 'Nobody'}</span>`;
  }
  return `<div class="chips" title="${esc(tip)}">${p.requested.map((r) => `<span class="chip ${r === me ? 'me' : ''} ${r.includes('/') ? 'team' : ''}">${esc(r.includes('/') ? r.split('/').pop() : person(r, me))}</span>`).join('')}</div>`;
}

function checksCell(checks) {
  if (!checks) return '<span class="hint">—</span>';
  const [icon, text] = { success: ['✓', 'Passing'], failure: ['✗', 'Failing'], pending: ['●', 'Running'] }[checks];
  return `<span class="ck ${checks}">${icon} ${text}</span>`;
}

/** A login as the viewer reads it. */
function person(login, me) {
  if (!login) return 'someone';
  return login === me ? 'you' : login;
}

// ---------- local git: PR worktrees, base mode, merging the default branch ----------

/** The base this browser diffs a worktree against; empty means origin's default branch. */
const baseFor = (repoId) => storageGet(`revu.base.${repoId}`) ?? '';

/**
 * Comments anchor to the working tree (new side) or to HEAD (old side). In base mode the
 * old side is the merge base, not HEAD, so it takes no new comments.
 */
const commentable = (side) => inPr() || side === 'new' || state.mode !== 'base';

async function loadRefs(repoId) {
  if (state.refs[repoId]) return;
  state.refs[repoId] = { loading: true, refs: [], defaultBranch: null };
  try {
    state.refs[repoId] = await api(`/api/refs?repo=${encodeURIComponent(repoId)}`);
  } catch (err) {
    state.refs[repoId] = { refs: [], defaultBranch: null, error: err.message };
  }
  if (state.view === 'local' && state.repoId === repoId) renderMain();
}

/** Base picker (in base mode) and the merge button, above a worktree's diff. */
function localBar() {
  const repo = state.repos.find((r) => r.id === state.repoId);
  if (!repo) return '';
  const info = state.refs[repo.id];
  if (!info) loadRefs(repo.id);
  const def = info?.defaultBranch;
  const base =
    state.mode === 'base'
      ? `<label class="hint" for="base-input">Base</label>
        <input id="base-input" class="base-input" list="base-refs" value="${esc(baseFor(repo.id))}" placeholder="${esc(def ? `origin/${def}` : 'origin/main')}" autocomplete="off" spellcheck="false" />
        <datalist id="base-refs">${(info?.refs ?? []).map((r) => `<option value="${esc(r)}"></option>`).join('')}</datalist>
        <span class="hint">${state.data?.base ? `diffing against the merge base with ${esc(state.data.base)}` : ''} · only in this browser</span>`
      : '';
  const canMerge = repo.branch && def && repo.branch !== def;
  const merge = canMerge
    ? `<button class="btn small" data-action="merge-default" ${state.busy ? 'disabled' : ''} title="Fetch origin/${esc(def)} and merge it into ${esc(repo.branch)}. Nothing is pushed.">Merge origin/${esc(def)}</button>`
    : '';
  return base || merge ? `<div class="toolbar local-bar">${base}<span class="grow"></span>${merge}</div>` : '';
}

/** "Check out locally" on a PR, or a link to the worktree that already has its branch. */
function prLocalButton(pr) {
  const key = state.prRef;
  const local = state.prLocal[key];
  if (local === undefined) {
    state.prLocal[key] = 'loading';
    const q = `pr=${encodeURIComponent(key)}&head=${encodeURIComponent(pr.headRefName)}&cross=${pr.isCrossRepository ? 1 : 0}`;
    api(`/api/pr/local?${q}`)
      .then((r) => (state.prLocal[key] = r))
      .catch(() => (state.prLocal[key] = { clone: null, repo: null }))
      .finally(() => inPr() && state.prRef === key && renderMain());
    return '';
  }
  if (local === 'loading') return '';
  if (local.repo) return `<a class="btn small" href="#repo=${encodeURIComponent(local.repo)}" title="This branch is checked out locally">Open local worktree</a>`;
  if (!local.clone) return `<button class="btn small" disabled title="No clone of ${esc(pr.repo)} under revu's folders">Check out locally</button>`;
  return `<button class="btn small" data-action="pr-checkout" ${state.busy ? 'disabled' : ''} title="Fetch ${esc(pr.headRefName)} into ${esc(local.clone)}/.worktrees/">Check out locally</button>`;
}

function renderPrHeader(pr) {
  const closed = pr.state !== 'OPEN' ? `<span class="badge">${esc(pr.state.toLowerCase())}</span> ` : '';
  return `
    <div class="pr-head">
      <div class="row">
        <h2 class="grow">${esc(pr.title)} <span class="hint">#${pr.number}</span></h2>
        ${pr.conflicts ? `<button class="btn small danger" data-action="pr-resolve" ${state.busy ? 'disabled' : ''} title="Check the branch out locally, merge ${esc(pr.baseRefName)} into it and resolve the conflicts here">Resolve conflicts locally</button>` : ''}
        ${prLocalButton(pr)}
        <button class="btn small" data-action="pr-copy-link" data-url="${esc(pr.url)}" title="${esc(pr.url)}">Copy link</button>
        <a class="btn small" href="${esc(pr.url)}" target="_blank" rel="noopener">Open on GitHub ↗</a>
      </div>
      <div class="hint">${pr.isDraft ? '<span class="badge">draft</span> ' : ''}${pr.conflicts ? `<span class="badge conflicts" title="GitHub cannot merge it into ${esc(pr.baseRefName)} cleanly">conflicts</span> ` : ''}${closed}<b>${esc(pr.author ?? 'ghost')}</b> wants to merge
        <code>${esc(pr.headRefName)}</code> into <code>${esc(pr.baseRefName)}</code> · ${esc(pr.repo)} · opened ${relTime(pr.createdAt)} · ${reviewLabel(pr.review)}</div>
      ${reviewersRow(pr)}
      ${pr.body.trim() ? `<details class="pr-body"><summary>Description</summary><div class="msg-body">${md(pr.body)}</div></details>` : ''}
    </div>`;
}

// ---------- asking for reviews ----------

const REVIEWED = { APPROVED: ['✓', 'approved'], CHANGES_REQUESTED: ['✗', 'changes_requested'], COMMENTED: ['💬', 'commented'], DISMISSED: ['–', 'none'] };
const isBotLogin = (login) => /\[bot\]$|^github-actions$|^copilot/i.test(login);

/** Who is asked, who has reviewed, and the button to ask someone else. */
function reviewersRow(pr) {
  const asked = pr.requestedReviewers.map(
    (r) => `<span class="chip ${r.kind === 'team' ? 'team' : ''}" title="${esc(`${r.name ?? r.login}: review requested`)}">${esc(r.kind === 'team' ? r.login.split('/')[1] : r.login)}
      <button class="chip-x" data-action="reviewer-remove" data-kind="${r.kind}" data-login="${esc(r.login)}" title="Withdraw the request" ${state.busy ? 'disabled' : ''}>×</button></span>`,
  );
  const done = pr.reviewedBy
    .filter((r) => !isBotLogin(r.login))
    .map((r) => {
      const [icon, cls] = REVIEWED[r.state] ?? ['', 'none'];
      return `<span class="chip rv ${cls}" title="${esc(`${r.login}: ${r.state.toLowerCase().replace('_', ' ')}`)}">${icon} ${esc(r.login)}</span>`;
    });
  return `<div class="reviewers-row"><span class="hint">Reviewers</span>${[...asked, ...done].join('') || '<span class="hint">none yet</span>'}
    <span class="picker-anchor"><button class="btn small" data-action="reviewer-picker" ${state.busy ? 'disabled' : ''}>+ Request review</button><div id="reviewer-picker"></div></span></div>`;
}

/**
 * Who to offer before anything is typed: GitHub's suggestions, then the people and teams who
 * review your other PRs, most often first. Teams only from this PR's organization.
 */
function reviewerSuggestions(pr) {
  const me = state.data?.me?.name ?? state.prLists.authored?.viewer;
  const taken = new Set([pr.author, me, ...pr.requestedReviewers.map((r) => r.login)].filter(Boolean));
  const counts = new Map();
  for (const p of state.prLists.authored?.items ?? []) {
    for (const login of [...p.requested, ...p.reviewers.map((r) => r.login)]) counts.set(login, (counts.get(login) ?? 0) + 1);
  }
  const org = pr.repo.split('/')[0];
  const recent = [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([login]) => login)
    .filter((login) => (login.includes('/') ? login.startsWith(`${org}/`) : !isBotLogin(login)))
    .map((login) => ({ kind: login.includes('/') ? 'team' : 'user', login, name: null, why: 'reviews your PRs' }));
  const seen = new Set();
  return [...pr.suggestedReviewers.map((r) => ({ ...r, why: 'suggested by GitHub' })), ...recent]
    .filter((r) => !taken.has(r.login) && !seen.has(r.login) && seen.add(r.login))
    .slice(0, 10);
}

/**
 * What the picker works on. For the selection there is no one PR, so people are looked up in
 * the first selected PR's repo and teams in its organization.
 */
function pickerTarget() {
  if (state.picker?.scope === 'selection') {
    const refs = [...state.selected];
    const [owner, repo] = (refs[0] ?? '').split('/');
    return { ref: refs[0], pr: { author: null, requestedReviewers: [], suggestedReviewers: [], repo: `${owner}/${repo}` } };
  }
  return { ref: state.prRef, pr: state.data?.pr };
}

/** The request-review picker, under the button that opened it. The input is made once, so typing keeps focus. */
function renderPicker() {
  for (const id of ['reviewer-picker', 'bulk-picker']) {
    const other = document.getElementById(id);
    if (other && !(state.picker && (state.picker.scope === 'selection') === (id === 'bulk-picker'))) other.innerHTML = '';
  }
  const p = state.picker;
  if (!p) return;
  const host = $(p.scope === 'selection' ? '#bulk-picker' : '#reviewer-picker');
  const { ref, pr } = pickerTarget();
  if (!host || !ref || !pr) return;
  if (!host.querySelector('#reviewer-q')) {
    host.innerHTML = `<div class="popover picker">${p.scope === 'selection' ? '<div class="hint">Asks on every selected open PR</div>' : ''}<input id="reviewer-q" class="filter" placeholder="Search people and teams" autocomplete="off" spellcheck="false" /><div id="reviewer-results"></div></div>`;
    host.querySelector('#reviewer-q').value = p.q;
    host.querySelector('#reviewer-q').focus();
  }
  const taken = new Set(pr.requestedReviewers.map((r) => r.login));
  const typed = p.q.trim();
  const list = typed ? (p.results ?? []).filter((r) => !taken.has(r.login)) : reviewerSuggestions(pr);
  const note = p.error ? esc(p.error) : typed && p.loading ? 'Searching…' : typed ? (list.length ? '' : 'Nobody matches.') : list.length ? 'Suggestions' : 'Type a name or login.';
  host.querySelector('#reviewer-results').innerHTML =
    (note ? `<div class="hint">${note}</div>` : '') +
    list
      .map(
        (r) => `<button class="side-item" data-action="reviewer-add" data-kind="${r.kind}" data-login="${esc(r.login)}" ${state.busy ? 'disabled' : ''}>
          <span class="name">${r.kind === 'team' ? '👥 ' : ''}${esc(r.kind === 'team' ? r.login.split('/')[1] : r.login)}${r.name ? ` <span class="sub">${esc(r.name)}</span>` : ''}</span>${r.why ? `<span class="hint">${esc(r.why)}</span>` : ''}</button>`,
      )
      .join('');
}

let pickerTimer = null;
function pickerSearch(q) {
  state.picker.q = q;
  clearTimeout(pickerTimer);
  if (!q.trim()) return renderPicker();
  state.picker.loading = true;
  renderPicker();
  const picker = state.picker;
  pickerTimer = setTimeout(async () => {
    try {
      const { reviewers } = await api(`/api/pr/reviewers?pr=${encodeURIComponent(pickerTarget().ref)}&q=${encodeURIComponent(q.trim())}`);
      if (picker.q === q) Object.assign(picker, { results: reviewers, error: null });
    } catch (err) {
      picker.error = err.message;
    }
    picker.loading = false;
    if (state.picker === picker) renderPicker();
  }, 250);
}

// ---------- acting on selected pull requests ----------

/** What each bulk action does, and which selected PRs it applies to. There is no merge. */
const BULK = {
  approve: {
    label: 'Approve selected',
    verb: 'Approve',
    done: 'Approved',
    note: 'GitHub does not let you approve your own pull requests.',
    applies: (p, me) => p.state === 'OPEN' && p.author !== me,
    why: 'merged, closed or yours',
  },
  ready: {
    label: 'Mark selected ready for review',
    verb: 'Mark ready for review',
    done: 'Marked ready',
    note: 'Takes drafts out of draft; GitHub notifies their reviewers.',
    applies: (p) => p.state === 'OPEN' && p.isDraft,
    why: 'not drafts',
  },
  close: {
    label: 'Close selected',
    verb: 'Close',
    done: 'Closed',
    note: 'Closes without merging. They can be reopened on GitHub.',
    applies: (p) => p.state === 'OPEN',
    why: 'already merged or closed',
  },
};

/** The selected PRs an action applies to, and how many it skips. PRs not loaded here are tried and left to GitHub. */
function bulkTargets(action) {
  const loaded = loadedPrs();
  const me = state.prLists.authored?.viewer ?? state.prLists.review?.viewer;
  const refs = [...state.selected];
  const targets = refs.filter((r) => !loaded.has(r) || BULK[action].applies(loaded.get(r), me));
  return { targets, skipped: refs.length - targets.length };
}

function renderBulkMenu() {
  const host = $('#bulk-menu');
  if (!host) return;
  host.innerHTML = !state.bulkMenu
    ? ''
    : `<div class="popover bulk-menu" role="menu">${Object.entries(BULK)
        .map(([action, a]) => {
          const { targets, skipped } = bulkTargets(action);
          return `<button class="side-item" role="menuitem" data-action="bulk-act" data-act="${action}" ${targets.length && !state.busy ? '' : 'disabled'}>
            <span class="name">${a.label} <span class="count">${targets.length}</span></span>
            <span class="hint">${a.note}${skipped ? ` Skips ${skipped} ${a.why}.` : ''}</span></button>`;
        })
        .join('')}</div>`;
}

/** Run a bulk action on the selected PRs it applies to, after a confirmation that lists them. */
async function bulkAct(action) {
  const a = BULK[action];
  const { targets, skipped } = bulkTargets(action);
  state.bulkMenu = false;
  renderBulkMenu();
  if (state.busy || !targets.length) return;
  const n = `${targets.length} pull request${targets.length === 1 ? '' : 's'}`;
  if (!confirm(`${a.verb} ${n} on GitHub? ${a.note}${skipped ? ` ${skipped} ${a.why} are skipped.` : ''}\n\n${targets.map(shortRef).join('\n')}`)) return;
  state.busy = true;
  toast(`${a.verb}: ${n}…`);
  try {
    const { results } = await api('/api/prs/bulk', { action, prs: targets });
    const failed = results.filter((r) => r.error);
    toast(
      `${a.done} ${results.length - failed.length} of ${results.length}.` +
        (failed.length ? ` Failed on ${failed.map((f) => `${shortRef(f.ref)} (${f.error})`).join('; ')}.` : '') +
        (skipped ? ` Skipped ${skipped} ${a.why}.` : ''),
      failed.length ? 12000 : 5000,
    );
  } catch (err) {
    toast(err.message);
  } finally {
    state.busy = false;
  }
  // The lists rebuild on the server and arrive on the event stream; the connected view reloads here.
  if (state.graph) loadGraph(state.graph.refs, state.graph.depth, true);
}

/** Ask someone to review every selected open PR, after a confirmation; merged and closed ones are skipped. */
async function requestOnSelection(reviewer) {
  if (state.busy) return;
  const loaded = loadedPrs();
  const refs = [...state.selected];
  const open = refs.filter((r) => (loaded.get(r)?.state ?? 'OPEN') === 'OPEN');
  const skipped = refs.length - open.length;
  const who = reviewer.kind === 'team' ? `the ${reviewer.login.split('/')[1]} team` : reviewer.login;
  if (!open.length) return toast('None of the selected pull requests is open');
  const list = open.map(shortRef).join('\n');
  if (!confirm(`Ask ${who} to review ${open.length} pull request${open.length === 1 ? '' : 's'}? GitHub notifies them.${skipped ? ` ${skipped} merged or closed are skipped.` : ''}\n\n${list}`)) return;
  state.busy = true;
  state.picker = null;
  renderPicker();
  toast(`Asking ${who} on ${open.length} pull request${open.length === 1 ? '' : 's'}…`);
  try {
    const { results } = await api('/api/prs/reviewers', { prs: open, reviewers: [reviewer] });
    const failed = results.filter((r) => r.error);
    const done = results.length - failed.length;
    toast(
      `Asked ${who} on ${done} of ${results.length}.` +
        (failed.length ? ` Failed on ${failed.map((f) => `${shortRef(f.ref)} (${f.error})`).join('; ')}.` : '') +
        (skipped ? ` Skipped ${skipped} merged or closed.` : ''),
      failed.length ? 12000 : 5000,
    );
  } catch (err) {
    toast(err.message);
  } finally {
    state.busy = false;
  }
}

/** Ask someone to review, or withdraw the request, on GitHub; then reload the PR. */
async function changeReviewers(reviewer, remove) {
  if (state.busy) return;
  state.busy = true;
  const who = reviewer.kind === 'team' ? `the ${reviewer.login.split('/')[1]} team` : reviewer.login;
  try {
    await api('/api/pr/reviewers', { pr: state.prRef, reviewers: [reviewer], remove });
    toast(remove ? `Withdrew the review request to ${who}` : `Asked ${who} to review`);
    if (!remove) state.picker = null;
  } catch (err) {
    toast(err.message);
  } finally {
    state.busy = false;
  }
  await refresh({ repos: false });
  renderPicker();
}

// ---------- events ----------

document.addEventListener('click', async (e) => {
  lastClicked = e.target;
  const el = e.target.closest('[data-action]');
  if (!el) {
    if (state.reviewOpen && !e.target.closest('.popover')) {
      state.reviewOpen = false;
      renderChrome();
    }
    if (state.bulkMenu && !e.target.closest('.bulk-menu')) {
      state.bulkMenu = false;
      renderBulkMenu();
    }
    if (state.picker && !e.target.closest('.picker')) {
      state.picker = null;
      renderPicker();
    }
    if (state.pinsOpen && !e.target.closest('.pins')) {
      state.pinsOpen = false;
      state.renamingPin = null;
      renderPins();
    }
    return;
  }
  const d = el.dataset;
  switch (d.action) {
    case 'pr-kind':
      state.prKind = d.kind;
      storageSet('revu.prKind', d.kind);
      location.hash = listHash(d.kind);
      break;
    case 'pr-sort': {
      const same = state.prSort.key === d.key;
      // Dates start newest first; text columns start A to Z.
      const firstDir = ['title', 'repo'].includes(d.key) ? 'asc' : 'desc';
      state.prSort = { key: d.key, dir: same ? (state.prSort.dir === 'asc' ? 'desc' : 'asc') : firstDir };
      storageSet('revu.prSort', JSON.stringify(state.prSort));
      renderMain();
      syncHash();
      break;
    }
    case 'pr-tag':
      state.prTag = d.tag;
      storageSet('revu.prTag', d.tag);
      renderDashboard();
      syncHash();
      break;
    case 'pr-group':
      if (state.graph) state.graphGroup = d.group;
      else {
        state.prGroup = d.group;
        storageSet('revu.prGroup', d.group);
      }
      renderMain();
      syncHash();
      break;
    case 'pr-select':
      el.checked ? state.selected.add(d.ref) : state.selected.delete(d.ref);
      syncSelection();
      break;
    case 'pr-select-all':
      for (const ref of refsUnder(el)) el.checked ? state.selected.add(ref) : state.selected.delete(ref);
      syncSelection();
      break;
    case 'pr-select-none':
      state.selected.clear();
      syncSelection();
      break;
    case 'pr-select-branch': {
      const loaded = loadedPrs();
      const branches = new Set([...state.selected].map((r) => loaded.get(r)?.headRefName).filter(Boolean));
      const before = state.selected.size;
      const list = state.graph ? state.graph.data : state.prLists[state.prKind];
      for (const p of list?.items ?? []) if (branches.has(p.headRefName)) state.selected.add(p.ref);
      const added = state.selected.size - before;
      toast(added ? `Selected ${added} more on the same branch` : 'No other PR in this list has the same branch name');
      syncSelection();
      break;
    }
    case 'pr-copy':
      try {
        await copyText([...state.selected].map(prUrl).join('\n'));
        toast(`Copied ${state.selected.size} link${state.selected.size === 1 ? '' : 's'}`);
      } catch (err) {
        toast(err.message);
      }
      break;
    case 'pr-filter-clear':
      if (state.graph) state.graphFilter = '';
      else state.prFilter = '';
      renderDashboard();
      syncHash();
      $('#pr-filter').focus();
      break;
    case 'pr-copy-link':
      try {
        await copyText(d.url);
        toast('Copied the link');
      } catch (err) {
        toast(err.message);
      }
      break;
    case 'pr-only':
      if (state.selected.size > 50) toast('Select at most 50 pull requests to show on their own');
      else {
        state.graphFilter = '';
        location.hash = graphHash([...state.selected], 0);
      }
      break;
    case 'graph-depth':
      location.hash = graphViewHash(Number(d.depth));
      break;
    case 'pr-graph':
      if (state.selected.size > 50) toast('Select at most 50 pull requests to show what they connect to');
      else {
        state.graphFilter = '';
        location.hash = graphHash([...state.selected]);
      }
      break;
    case 'graph-open-only':
      state.graphOpenOnly = el.checked;
      renderDashboard();
      syncHash();
      break;
    case 'pr-resolve': {
      e.preventDefault();
      const pr = state.data?.pr;
      if (state.busy || !pr || !confirm(`Check out ${pr.headRefName} locally and merge origin/${pr.baseRefName} into it? Conflicts stay in the worktree for you to resolve; nothing is pushed.`)) return;
      state.busy = true;
      renderMain();
      try {
        toast(`Merging origin/${pr.baseRefName}…`);
        const r = await api('/api/pr/resolve-start', { pr: state.prRef });
        state.prLocal[state.prRef] = { clone: true, repo: r.repo };
        state.repos = [];
        toast(r.message);
        location.hash = r.conflicts.length ? `resolve=${encodeURIComponent(r.repo)}` : `repo=${encodeURIComponent(r.repo)}`;
      } catch (err) {
        toast(err.message);
      } finally {
        state.busy = false;
        renderMain();
      }
      break;
    }
    case 'rs-claude':
    case 'rs-claude-stop':
    case 'rs-finish':
    case 'rs-abort':
    case 'rs-write':
    case 'rs-mark':
    case 'rs-help':
      e.preventDefault();
      await resolverAction(d.action);
      break;
    case 'rs-file':
      resolverSelect(d.fileIdx);
      break;
    case 'rs-conflict':
      if (!e.target.closest('textarea')) resolverSelect(undefined, d.conflictIdx);
      break;
    case 'pr-checkout': {
      if (state.busy) return;
      state.busy = true;
      renderMain();
      try {
        toast('Fetching the branch…');
        const r = await api('/api/pr/checkout', { pr: state.prRef });
        state.prLocal[state.prRef] = { clone: true, repo: r.repo };
        state.repos = [];
        toast(r.created ? `Checked out ${r.branch} at ${r.path}` : `${r.branch} is already checked out at ${r.path}`);
        location.hash = `repo=${encodeURIComponent(r.repo)}`;
      } catch (err) {
        toast(err.message);
      } finally {
        state.busy = false;
        renderMain();
      }
      break;
    }
    case 'merge-default': {
      const repo = state.repos.find((r) => r.id === state.repoId);
      const def = state.refs[state.repoId]?.defaultBranch;
      if (state.busy || !repo || !confirm(`Fetch origin/${def} and merge it into ${repo.branch}? Nothing is pushed.`)) return;
      state.busy = true;
      renderMain();
      try {
        toast(`Merging origin/${def}…`);
        const r = await api('/api/worktree/merge-default', { repo: repo.id });
        toast(r.message);
        await refresh();
      } catch (err) {
        toast(err.message);
      } finally {
        state.busy = false;
        renderMain();
      }
      break;
    }
    case 'pr-refresh':
      if (state.graph) {
        await loadGraph(state.graph.refs, state.graph.depth, true);
        break;
      }
      await loadPrs({ force: true });
      break;
    case 'pr-all-repo': {
      if (state.busy) return;
      const on = el.checked;
      state.busy = true;
      try {
        await api('/api/prs/all-repos', { repo: d.repo, on });
        toast(on ? `Showing all open PRs in ${d.repo}` : `Showing only PRs you are asked to review in ${d.repo}`);
        // The server starts a rebuild after the change; this load waits for it.
        await loadPrs();
      } catch (err) {
        el.checked = !on;
        toast(err.message);
      } finally {
        state.busy = false;
      }
      break;
    }
    case 'pr-approve': {
      e.preventDefault();
      if (state.busy || !confirm(`Approve ${d.label} on GitHub?`)) return;
      state.busy = true;
      try {
        toast('Approving on GitHub…');
        await api('/api/pr/review/submit', { pr: d.pr, verdict: 'approve', summary: '' });
        toast(`Approved ${d.label}`);
        // The whole list takes a while to rebuild; do not hold up the next approval for it.
        loadPrs({ quiet: true });
      } catch (err) {
        toast(err.message);
      } finally {
        state.busy = false;
      }
      break;
    }
    case 'repo':
      location.hash = `repo=${encodeURIComponent(d.repo)}`;
      break;
    case 'mode':
      state.mode = d.mode;
      storageSet('revu.mode', d.mode);
      await refresh({ repos: false });
      break;
    case 'jump':
      state.collapsedFiles.delete(d.file);
      state.openedFiles.add(d.file);
      render();
      document.getElementById(`file-${cssId(d.file)}`)?.scrollIntoView({ block: 'start' });
      break;
    case 'collapse': {
      const entry = fileEntries().find((f) => f.path === d.file);
      const set = entry && isViewed(entry) ? state.openedFiles : state.collapsedFiles;
      set.has(d.file) ? set.delete(d.file) : set.add(d.file);
      render();
      break;
    }
    case 'viewed': {
      e.preventDefault();
      const entry = fileEntries().find((f) => f.path === d.file);
      const nowViewed = !isViewed(entry);
      setViewed(d.file, nowViewed);
      render();
      // Marking a file viewed collapses it; keep its header in view instead of jumping past it.
      if (nowViewed) document.getElementById(`file-${cssId(d.file)}`)?.scrollIntoView({ block: 'nearest' });
      break;
    }
    case 'load-file':
      state.loadedFiles.add(d.file);
      render();
      break;
    case 'collapse-all':
      for (const f of fileEntries()) state.collapsedFiles.add(f.path);
      state.openedFiles.clear();
      render();
      break;
    case 'expand-all':
      state.collapsedFiles.clear();
      for (const f of fileEntries()) state.openedFiles.add(f.path);
      render();
      break;
    case 'fold-section':
      state.foldedSections.has(d.section) ? state.foldedSections.delete(d.section) : state.foldedSections.add(d.section);
      storageSet('revu.folded', [...state.foldedSections].join(','));
      renderSidebar();
      document.querySelector(`[data-section=${d.section}]`)?.focus();
      break;
    case 'toggle-dir':
      state.collapsedDirs.has(d.dir) ? state.collapsedDirs.delete(d.dir) : state.collapsedDirs.add(d.dir);
      renderSidebar();
      break;
    case 'compose':
      state.composer = { file: d.file, line: Number(d.line), side: d.side };
      state.autofocus = `compose:${d.file}:${d.side}:${d.line}`;
      render();
      break;
    case 'compose-cancel':
      state.composer = null;
      render();
      break;
    case 'toggle-suggest':
      state.suggesting.has(d.key) ? state.suggesting.delete(d.key) : state.suggesting.add(d.key);
      render();
      break;
    case 'compose-submit': {
      const c = state.composer;
      const key = `compose:${c.file}:${c.side}:${c.line}`;
      const body = (state.drafts[key] ?? '').trim();
      if (!body) return toast('Write a comment first');
      const suggestion = state.suggesting.has(key) ? (state.drafts[`${key}:suggestion`] ?? null) : null;
      const pending = state.data.pendingReview;
      await act(
        '/api/comment',
        {
          file: c.file,
          line: c.line,
          side: c.side,
          body,
          suggestion,
          ...(d.mode === 'review' ? (pending ? { reviewId: pending.id } : { startReview: true }) : {}),
        },
        () => {
          state.composer = null;
          delete state.drafts[key];
          delete state.drafts[`${key}:suggestion`];
          state.suggesting.delete(key);
        },
      );
      break;
    }
    case 'reply-open':
      state.openReplies.add(d.thread);
      state.autofocus = `reply:${d.thread}`;
      render();
      break;
    case 'reply-cancel':
      state.openReplies.delete(d.thread);
      render();
      break;
    case 'reply': {
      const key = `reply:${d.thread}`;
      const body = (state.drafts[key] ?? '').trim();
      if (!body) return toast('Write a reply first');
      await act('/api/reply', { threadId: d.thread, body, markAddressed: !!state.drafts[`${key}:addressed`] }, () => {
        delete state.drafts[key];
        delete state.drafts[`${key}:addressed`];
        state.openReplies.delete(d.thread);
      });
      break;
    }
    case 'status':
      await act('/api/status', { threadId: d.thread, status: d.status });
      break;
    case 'apply':
      await act('/api/apply', { threadId: d.thread, messageId: d.message });
      break;
    case 'delete':
      if (confirm(`Delete ${d.thread}?`)) await act('/api/delete', { threadId: d.thread });
      break;
    case 'expand':
      state.expanded.has(d.thread) ? state.expanded.delete(d.thread) : state.expanded.add(d.thread);
      render();
      break;
    case 'bulk-menu':
      state.bulkMenu = !state.bulkMenu;
      renderBulkMenu();
      break;
    case 'bulk-act':
      await bulkAct(d.act);
      break;
    case 'reviewer-picker':
    case 'bulk-picker': {
      const scope = d.action === 'bulk-picker' ? 'selection' : 'pr';
      state.picker = state.picker?.scope === scope ? null : { scope, q: '', results: null, loading: false, error: null };
      renderPicker();
      break;
    }
    case 'reviewer-add':
      if (state.picker?.scope === 'selection') {
        await requestOnSelection({ kind: d.kind, login: d.login });
        break;
      }
      await changeReviewers({ kind: d.kind, login: d.login }, false);
      break;
    case 'reviewer-remove':
      await changeReviewers({ kind: d.kind, login: d.login }, d.action === 'reviewer-remove');
      break;
    case 'pins-toggle':
      state.pinsOpen = !state.pinsOpen;
      state.renamingPin = null;
      if (state.pinsOpen) loadPins();
      renderPins();
      break;
    case 'pin-open':
      e.preventDefault();
      openPin(state.pins.find((p) => p.id === d.pin));
      break;
    case 'pin-add':
    case 'pin-update':
    case 'pin-rename':
    case 'pin-rename-save':
    case 'pin-delete':
      await pinAction(d.action, d.pin);
      break;
    case 'review-toggle':
      state.reviewOpen = !state.reviewOpen;
      renderChrome();
      break;
    case 'review-submit':
      await submitReview();
      break;
    case 'review-discard':
      if (confirm('Discard your pending review and all of its comments?')) {
        await act('/api/review/discard', { reviewId: state.data.pendingReview.id }, () => (state.reviewOpen = false));
      }
      break;
  }
});

async function submitReview() {
  const verdict = inPr() && state.data.pr.viewerDidAuthor ? 'comment' : (state.drafts['review-verdict'] ?? 'comment');
  const summary = state.drafts['review-summary'] ?? '';
  let reviewId = state.data.pendingReview?.id ?? null;
  try {
    // A local review with only a summary or verdict has no pending review yet; start one to submit.
    // GitHub takes a verdict-only review in one call, so PR mode sends no reviewId instead.
    if (!reviewId && !inPr()) reviewId = (await api('/api/review/start', { repo: state.repoId })).id;
  } catch (err) {
    return toast(err.message);
  }
  await act('/api/review/submit', { reviewId, verdict, summary }, () => {
    state.reviewOpen = false;
    delete state.drafts['review-summary'];
    delete state.drafts['review-verdict'];
  });
}

// The base input commits on Enter, blur or a pick from its list.
document.addEventListener('change', async (e) => {
  if (e.target.id !== 'base-input' || !state.repoId) return;
  const value = e.target.value.trim();
  if (value) storageSet(`revu.base.${state.repoId}`, value);
  else localStorage.removeItem(`revu.base.${state.repoId}`);
  try {
    await refresh({ repos: false });
  } catch (err) {
    toast(err.message);
  }
});

document.addEventListener('input', (e) => {
  const key = e.target.dataset?.draft;
  if (key) state.drafts[key] = e.target.type === 'checkbox' ? e.target.checked : e.target.type === 'radio' ? e.target.value : e.target.value;
  if (e.target.id === 'pr-filter') {
    if (state.graph) state.graphFilter = e.target.value;
    else state.prFilter = e.target.value;
    renderDashboard();
    syncHash();
  }
  if (e.target.id === 'reviewer-q') pickerSearch(e.target.value);
  if (e.target.id === 'repo-filter') {
    if (inPr()) state.fileFilter = e.target.value;
    else state.repoFilter = e.target.value;
    renderSidebar();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.target.classList?.contains('pin-name') && e.key === 'Enter') {
    pinAction('pin-rename-save', e.target.dataset.pin);
    return;
  }
  if (e.key === 'Escape' && state.bulkMenu) {
    state.bulkMenu = false;
    renderBulkMenu();
    return;
  }
  if (e.key === 'Escape' && state.picker) {
    state.picker = null;
    renderPicker();
    return;
  }
  if (e.key === 'Escape' && state.pinsOpen) {
    state.pinsOpen = false;
    state.renamingPin = null;
    renderPins();
    return;
  }
  if (e.target.tagName !== 'TEXTAREA') return;
  if (e.key === 'Escape') {
    if (state.composer && e.target.closest('.composer')) state.composer = null;
    state.reviewOpen = false;
    render();
  }
  // Cmd/Ctrl+Enter submits the nearest form: the primary button next to the textarea.
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.target.closest('.composer, .thread-foot, .popover')?.querySelector('.btn.primary')?.click();
  }
});

// ---------- live updates ----------

function connect() {
  const es = new EventSource('/api/events');
  const live = $('#live');
  es.onopen = () => live.classList.add('on');
  es.onerror = () => live.classList.remove('on');
  let diffTimer = null;
  let reposTimer = null;
  es.onmessage = (msg) => {
    const data = JSON.parse(msg.data);
    // The server rebuilt a PR list; fetch it unless this page already has that build.
    if (data.prs) {
      if (state.prLists[data.prs]?.fetchedAt !== data.fetchedAt) loadPrs({ kind: data.prs, quiet: true });
      return;
    }
    if (data.pins) {
      loadPins();
      return;
    }
    if (data.claude) {
      resolverEvent(data.claude);
      toast('Claude finished working on the conflicts');
      return;
    }
    const { repo } = data;
    resolverEvent(repo);
    if (state.view === 'local' && repo === state.repoId) {
      clearTimeout(diffTimer);
      diffTimer = setTimeout(() => refresh({ repos: false }), 50);
    }
    // Sidebar counts can lag; git status across every repo is the slow call.
    clearTimeout(reposTimer);
    reposTimer = setTimeout(() => refresh({ diff: false }), 1000);
  };
}

// ---------- focus and draft preservation ----------

function captureFocus() {
  const el = document.activeElement;
  if (!el?.dataset?.draft) return null;
  return { key: el.dataset.draft, start: el.selectionStart, end: el.selectionEnd, scroll: el.scrollTop };
}

function restoreFocus(focus) {
  const target = focus
    ? [...document.querySelectorAll('[data-draft]')].find((el) => el.dataset.draft === focus.key && el.tagName === 'TEXTAREA')
    : state.autofocus
      ? [...document.querySelectorAll('textarea[data-draft]')].find((el) => el.dataset.draft === state.autofocus)
      : null;
  state.autofocus = null;
  if (!target) return;
  target.focus({ preventScroll: true });
  if (focus) {
    target.setSelectionRange(focus.start, focus.end);
    target.scrollTop = focus.scroll;
  }
}

// ---------- helpers ----------

const EXTENSION_LANGUAGES = {
  tsx: 'typescript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', mts: 'typescript',
  html: 'xml', htm: 'xml', vue: 'xml', svg: 'xml', yml: 'yaml', tf: 'ini', toml: 'ini', cfg: 'ini',
  zsh: 'bash', sh: 'bash', h: 'c', hpp: 'cpp', cc: 'cpp', kts: 'kotlin', pyi: 'python', lkml: 'yaml',
};
const SPECIAL_FILES = { Makefile: 'makefile', Dockerfile: 'bash', Gemfile: 'ruby', Rakefile: 'ruby' };

/** highlight.js language for a path, or null to render plain text. */
function langFor(path) {
  const name = basename(path);
  if (SPECIAL_FILES[name]) return SPECIAL_FILES[name];
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  const lang = EXTENSION_LANGUAGES[ext] ?? ext;
  return lang && hljs.getLanguage(lang) ? lang : null;
}

// Lines are highlighted one at a time, so a construct spanning lines (a block
// comment, a triple-quoted string) only colours its first line. Results are
// cached because every live update re-renders the whole diff.
const highlightCache = new Map();
function highlight(text, lang) {
  if (!lang || !text) return esc(text);
  const key = `${lang}\0${text}`;
  let html = highlightCache.get(key);
  if (html === undefined) {
    html = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
    if (highlightCache.size > 50_000) highlightCache.clear();
    highlightCache.set(key, html);
  }
  return html;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** Minimal markdown: fenced code, inline code, bold, paragraphs. Everything is escaped first. */
function md(text) {
  // GitHub hides HTML comments (bots use them as markers); so does revu.
  const blocks = String(text).replace(/<!--[\s\S]*?-->/g, '').split(/```(?:\w*)\n?([\s\S]*?)```/g);
  return blocks
    .map((part, i) => {
      if (i % 2 === 1) return `<pre><code>${esc(part.replace(/\n$/, ''))}</code></pre>`;
      return part
        .split(/\n{2,}/)
        .filter((p) => p.trim())
        .map((p) => `<p>${esc(p).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>')}</p>`)
        .join('');
    })
    .join('');
}

function lineStats(diff) {
  let add = 0;
  let del = 0;
  for (const h of diff.hunks) for (const l of h.lines) l.kind === 'add' ? add++ : l.kind === 'del' && del++;
  return { add, del };
}

function groupBy(items, key) {
  const map = new Map();
  for (const item of items) map.set(key(item), [...(map.get(key(item)) ?? []), item]);
  return map;
}

function ago(iso) {
  if (!iso) return '';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

/** "3d ago", "5w ago": coarser than ago(), for ages measured in weeks. */
function relTime(iso) {
  if (!iso) return '';
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  const days = Math.floor(s / 86400);
  if (days < 14) return `${days}d ago`;
  if (days < 60) return `${Math.floor(days / 7)}w ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

function fullDate(iso) {
  return iso ? new Date(iso).toLocaleString() : '';
}

/** A review summary; long ones (CI bots write pages) fold behind their first line. */
function reviewSummary(text) {
  const lines = text.trim().split('\n');
  if (text.length < 600 && lines.length < 8) return `<div class="msg-body">${md(text)}</div>`;
  const first = lines[0].replace(/^#+\s*/, '');
  return `<details class="long-summary"><summary>${esc(first)}</summary><div class="msg-body">${md(text)}</div></details>`;
}

function verdictText(v) {
  return { approve: 'approved', request_changes: 'requested changes', comment: 'commented' }[v] ?? v;
}

const basename = (p) => p.split('/').pop();
const dirname = (p) => p.split('/').slice(0, -1).join('/');
const cssId = (p) => p.replace(/[^\w-]/g, '_');

function toast(message, ms = 4000) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), ms);
}

function readJson(raw) {
  try {
    return JSON.parse(raw ?? '{}') ?? {};
  } catch {
    return {};
  }
}

function storageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

// ---------- routing ----------
//   #prs, #prs=review     the pull request dashboard (the default)
//   #prs=…&graph=owner/repo/1,owner/repo/2
//                         the PRs connected to those
//   #prs=…&set=owner/repo/1,owner/repo/2
//                         only those PRs (the connected view at depth 0)
//   #pr=owner/repo/123    one pull request
//   #local, #repo=<id>    uncommitted changes in a worktree

function parseRoute() {
  const raw = location.hash.slice(1);
  const p = new URLSearchParams(raw);
  if (p.get('pr')) return { view: 'pr', prRef: p.get('pr') };
  if (p.get('resolve')) return { view: 'resolve', repoId: p.get('resolve') };
  if (p.get('repo')) return { view: 'local', repoId: p.get('repo') };
  if (raw === 'local') return { view: 'local' };
  if (p.has('prs')) {
    const only = (p.get('set') ?? '').split(',').filter(Boolean);
    const graph = only.length ? only : (p.get('graph') ?? '').split(',').filter(Boolean);
    const depth = only.length ? 0 : [1, 2, 3].includes(Number(p.get('depth'))) ? Number(p.get('depth')) : 2;
    const [key, dir] = (p.get('sort') ?? '').split('-');
    return {
      view: 'prs',
      prKind: p.get('prs') === 'review' ? 'review' : 'authored',
      graph: graph.length ? graph : null,
      depth,
      q: p.get('q') ?? '',
      group: GROUPS.includes(p.get('group')) ? p.get('group') : null,
      open: p.get('open') === '1',
      tag: PR_TAGS.some((t) => t.tag === p.get('tag')) ? p.get('tag') : null,
      sort: PR_SORT_VALUES[key] && ['asc', 'desc'].includes(dir) ? { key, dir } : null,
    };
  }
  return { view: 'prs' };
}

/** Drop everything tied to the diff on screen, before showing a different repo or pull request. */
function resetDiffState() {
  state.data = null;
  state.loadError = null;
  lastDiff = '';
  state.composer = null;
  state.reviewOpen = false;
  state.picker = null;
  state.fileFilter = '';
  state.collapsedFiles.clear();
  state.openedFiles.clear();
  state.collapsedDirs.clear();
  state.loadedFiles.clear();
  $('#main').scrollTop = 0;
}

async function applyRoute() {
  const r = parseRoute();
  const changed =
    r.view !== state.view ||
    (r.view === 'pr' && r.prRef !== state.prRef) ||
    (r.view === 'local' && r.repoId && r.repoId !== state.repoId);
  state.view = r.view;
  if (r.prRef) state.prRef = r.prRef;
  if (r.repoId) state.repoId = r.repoId;
  if (r.prKind && r.prKind !== state.prKind) {
    state.prKind = r.prKind;
    storageSet('revu.prKind', r.prKind);
  }
  // Opening a PR from the connected view keeps it, so the sidebar can lead back.
  if (r.view === 'prs' && !r.graph) state.graph = null;
  // The address says how the view is searched, grouped and sorted. Without a group or tag,
  // a list keeps this browser's last choice; a connected view starts at its defaults.
  if (r.view === 'prs') {
    if (r.graph) {
      state.graphFilter = r.q;
      state.graphGroup = r.group ?? 'distance';
      state.graphOpenOnly = r.open;
    } else {
      state.prFilter = r.q;
      if (r.group && r.group !== 'distance') state.prGroup = r.group;
      if (r.tag) state.prTag = r.tag;
    }
    if (r.sort) state.prSort = r.sort;
  }
  if (changed) resetDiffState();
  if (r.view === 'prs' && r.graph) {
    const g = state.graph;
    if (g?.refs.join() === r.graph.join() && g.depth === r.depth && !g.error) {
      render();
      return syncHash();
    }
    const loading = loadGraph(r.graph, r.depth);
    render();
    syncHash();
    return loading;
  }
  render();
  syncHash();

  try {
    if (state.view === 'prs') {
      if (!state.prLists[state.prKind] || isStale(state.prLists[state.prKind])) await loadPrs();
      else renderMain();
    } else if (state.view === 'pr') {
      await refresh({ repos: false });
    } else if (state.view === 'resolve') {
      if (!state.repos.length) loadRepos().then(renderChrome);
      await openResolver(state.repoId);
    } else {
      // The repo list decides which repo is selected, so it has to land before the first diff.
      if (!state.repos.length || !state.repoId) await loadRepos();
      renderChrome();
      await refresh({ repos: false });
    }
  } catch (err) {
    toast(err.message);
  }
}

const PR_POLL_MS = 60_000;
const isStale = (list) => Date.now() - new Date(list.fetchedAt).getTime() > PR_POLL_MS;

/**
 * GitHub has no push channel, so the server rebuilds the lists and announces each build on the
 * event stream. This poll is the fallback: it catches up on focus and covers a dropped stream.
 */
function pollGitHub() {
  if (document.visibilityState !== 'visible' || state.busy) return;
  if (state.view === 'pr' && !state.composer) refresh({ repos: false });
  if (state.view === 'prs') {
    const list = state.prLists[state.prKind];
    if (state.graph) renderDashboard();
    else if (!list || isStale(list)) loadPrs({ quiet: !!list });
    else renderDashboard();
  }
}

initResolver({ api, esc, toast, view: () => state.view, render: () => renderMain() });
window.addEventListener('hashchange', applyRoute);
document.addEventListener('visibilitychange', pollGitHub);
setInterval(pollGitHub, PR_POLL_MS);
applyRoute().then(() => {
  // Preload every PR list, so switching tabs never waits and both tab counts show.
  for (const { kind } of PR_KINDS) if (!state.prLists[kind]) loadPrs({ kind, quiet: true });
});
loadPins();
connect();
