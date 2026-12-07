// revu web UI: one module, no build step. State lives in `state`; every change
// calls render(), which rebuilds the page from it while keeping drafts and focus.

import hljs from '/vendor/highlight.js';

const params = new URLSearchParams(location.search);
const token = params.get('token') ?? '';

const state = {
  /** "prs" (the pull request dashboard), "pr" (one pull request) or "local" (a worktree's uncommitted changes). */
  view: 'prs',
  me: null,
  repos: [],
  repoFilter: '',
  repoId: null,
  /** The open pull request as "owner/repo/number". */
  prRef: null,
  /** Dashboard: which list, the loaded lists by kind, and how they are arranged. */
  prKind: storageGet('revu.prKind') === 'review' ? 'review' : 'authored',
  prLists: {},
  prError: null,
  prFilter: '',
  /** Review list only: "all", "migration" or "replication". */
  prTag: storageGet('revu.prTag') ?? 'all',
  prSort: readJson(storageGet('revu.prSort')).key ? readJson(storageGet('revu.prSort')) : { key: 'activity', dir: 'desc' },
  prGroup: storageGet('revu.prGroup') !== 'off',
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
  /** Draft key of a textarea an action just opened; the next render focuses it once. */
  autofocus: null,
  busy: false,
};

const $ = (sel) => document.querySelector(sel);

// ---------- data ----------

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-revu-token': token, ...(body ? { 'content-type': 'application/json' } : {}) },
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
  state.repos = repos;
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
      : `/api/diff?repo=${encodeURIComponent(state.repoId)}&mode=${state.mode}`,
  );
  // A newer request (repo or mode switch) superseded this one while it was in flight.
  if (seq !== diffSeq) return false;
  const raw = JSON.stringify(json);
  if (raw === lastDiff) return false;
  lastDiff = raw;
  state.data = json;
  return true;
}

/** Load a dashboard list. GitHub search is slow, so the server caches it for a minute unless forced. */
async function loadPrs({ force = false } = {}) {
  const kind = state.prKind;
  state.prLoading = true;
  if (state.view === 'prs') renderMain();
  try {
    state.prLists[kind] = await api(`/api/prs?kind=${kind}${force ? '&refresh=1' : ''}`);
    state.prError = null;
  } catch (err) {
    state.prError = err.message;
  } finally {
    state.prLoading = false;
  }
  if (state.view === 'prs') renderMain();
  else if (state.view === 'pr') renderSidebar();
}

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
  const tab = state.view === 'local' ? 'local' : 'prs';
  document.querySelectorAll('[data-tab]').forEach((a) => a.classList.toggle('on', a.dataset.tab === tab));
  $('#layout').classList.toggle('full', state.view === 'prs');
  $('#mode').hidden = state.view !== 'local';

  const repo = state.repos.find((r) => r.id === state.repoId);
  const pr = inPr() ? state.data?.pr : null;
  $('#repo-title').innerHTML =
    state.view === 'local' && repo
      ? `<b>${esc(repo.name)}</b>${repo.branch ? ` · ${esc(repo.branch)}` : ''} <span class="hint">${esc(repo.path)}</span>`
      : pr
        ? `<b>${esc(pr.repo)}#${pr.number}</b> · ${esc(pr.title)}`
        : '';
  document.querySelectorAll('[data-action=mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === state.mode));

  if (state.view === 'prs' || (inPr() && !state.data?.pr)) {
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
  if (state.view === 'prs') return;
  const filter = state.repoFilter.toLowerCase();
  $('#repo-filter').placeholder = inPr() ? 'Filter pull requests' : 'Filter repos';
  $('#repos').innerHTML = inPr() ? renderPrSidebar(filter) : renderRepoList(filter);
  renderFileTree();
}

/** The current dashboard list, so you can move between pull requests without going back. */
function renderPrSidebar(filter) {
  const items = (state.prLists[state.prKind]?.items ?? []).filter(
    (p) => !filter || `${p.repo} ${p.title} ${p.number}`.toLowerCase().includes(filter),
  );
  return (
    `<a class="side-item back" href="#prs">← All pull requests</a>` +
    `<div class="section-label">${state.prKind === 'review' ? 'Review requested' : 'Your pull requests'}</div>` +
    items
      .map(
        (p) => `<a class="side-item ${p.ref === state.prRef ? 'on' : ''}" href="#pr=${esc(p.ref)}" title="${esc(`${p.repo}#${p.number}: ${p.title}`)}">
          <span class="name">${esc(p.title)} <span class="sub">${esc(p.repo.split('/')[1])}#${p.number}</span></span>${reviewDot(p.review)}</a>`,
      )
      .join('')
  );
}

function renderRepoList(filter) {
  const repos = state.repos.filter((r) => !filter || r.name.toLowerCase().includes(filter) || (r.branch ?? '').toLowerCase().includes(filter));
  return (
    `<div class="section-label">Repositories</div>` +
    repos
      .map((r) => {
        const counts =
          (r.open ? `<span class="count open" title="Open threads">${r.open}</span>` : '') +
          (r.addressed ? `<span class="count addressed" title="Addressed threads">${r.addressed}</span>` : '') +
          (r.changed ? `<span class="count" title="Changed files">${r.changed}</span>` : '');
        return `<button class="side-item ${r.id === state.repoId ? 'on' : ''} ${r.changed || r.open ? '' : 'dim'}" data-action="repo" data-repo="${esc(r.id)}" title="${esc(r.path)}">
          <span class="name">${esc(r.name)} <span class="sub">${esc(r.branch ?? '')}</span></span>${counts}</button>`;
      })
      .join('')
  );
}

function renderFileTree() {
  const files = state.data ? fileEntries() : [];
  const viewedCount = files.filter((f) => isViewed(f)).length;
  $('#files').innerHTML = files.length
    ? `<div class="section-label">Files <span class="hint">· ${viewedCount}/${files.length} viewed</span></div>` +
      renderTreeNode(compressTree(buildTree(files)), 0)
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
        const collapsed = state.collapsedDirs.has(dir.path);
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
  const head = (inPr() ? renderPrHeader(state.data.pr) : '') + reviewBar + toolbar;
  if ($('#main-head').dataset.html !== head) {
    $('#main-head').innerHTML = head;
    $('#main-head').dataset.html = head;
  }

  const list = $('#file-list');
  if (files.length === 0) {
    const what = hidden ? 'Only permission changes' : `No ${state.mode === 'head' ? 'uncommitted' : 'unstaged'} changes`;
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
        <td class="num">${l.newLine ?? ''}<button class="add-btn" data-action="compose" data-file="${esc(path)}" data-line="${line}" data-side="${side}" title="Comment on this line">+</button></td>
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
          <input id="pr-filter" class="filter" placeholder="Filter by title, repo, branch or person" autocomplete="off" />
          <label class="check"><input type="checkbox" id="pr-group" data-action="pr-group" /> Group by repository</label>
          <span class="grow"></span>
          <span id="dash-status" class="hint"></span>
          <button class="btn small" data-action="pr-refresh">Refresh</button>
        </div>
        <div id="dash-table"></div>
      </div>`;
    $('#pr-filter').value = state.prFilter;
  }
  const list = state.prLists[state.prKind];
  $('#dash-tabs').innerHTML = PR_KINDS.map(({ kind, label }) => {
    const total = state.prLists[kind]?.total;
    return `<button class="${kind === state.prKind ? 'on' : ''}" data-action="pr-kind" data-kind="${kind}">${label}${total !== undefined ? ` <span class="count">${total}</span>` : ''}</button>`;
  }).join('');
  const reviewing = state.prKind === 'review';
  $('#dash-tags').hidden = !reviewing || !list;
  if (reviewing && list) {
    const count = (tag) => list.items.filter((p) => tag === 'all' || p.tags.includes(tag)).length;
    $('#dash-tags').innerHTML = PR_TAGS.map(
      ({ tag, label, title }) =>
        `<button class="${tag === state.prTag ? 'on' : ''}" data-action="pr-tag" data-tag="${tag}" title="${esc(title)}">${label} <span class="count">${count(tag)}</span></button>`,
    ).join('');
  }
  $('#pr-group').checked = state.prGroup;
  $('#dash-status').textContent = state.prLoading ? 'Loading from GitHub…' : list ? `Updated ${relTime(list.fetchedAt)}` : '';
  $('#dash-table').innerHTML = !list
    ? `<p class="empty">${state.prError ? esc(state.prError) : 'Loading pull requests from GitHub…'}</p>`
    : prTable(list);
}

function prTable(list) {
  const filter = state.prFilter.trim().toLowerCase();
  const me = list.viewer;
  const tag = list.kind === 'review' ? state.prTag : 'all';
  const rows = list.items.filter(
    (p) =>
      (tag === 'all' || p.tags.includes(tag)) &&
      (!filter ||
      [p.title, p.repo, p.headRefName, `#${p.number}`, p.author, ...p.requested, ...p.reviewers.map((r) => r.login)]
        .join(' ')
        .toLowerCase()
        .includes(filter)),
  );
  const reviewing = list.kind === 'review';
  const codegen = list.codegen?.count
    ? ` · ${list.codegen.count} code-gen PRs left out (<a href="${esc(list.codegen.url)}" target="_blank" rel="noopener">see them on GitHub ↗</a>)`
    : '';
  if (rows.length === 0) {
    const why = list.items.length ? 'No pull requests match the filter.' : reviewing ? 'Nobody is waiting on your review.' : 'You have no open pull requests.';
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

  const columns = PR_COLUMNS.filter((c) => !(c.ungrouped && state.prGroup));
  const span = columns.length + (reviewing ? 1 : 0);
  const head = `<tr>${columns
    .map((c) => {
      const on = c.key === key;
      return `<th class="${on ? 'sorted' : ''}"><button data-action="pr-sort" data-key="${c.key}">${c.label}${on ? (dir === 'asc' ? ' ▲' : ' ▼') : ''}</button></th>`;
    })
    .join('')}${reviewing ? '<th></th>' : ''}</tr>`;

  let body;
  if (state.prGroup) {
    // Groups appear in the order of their best row, so "by repository, then by date" falls out of the sort.
    body = [...groupBy(rows, (p) => p.repo)]
      .map(
        ([repo, prs]) =>
          `<tr class="group"><td colspan="${span}"><b>${esc(repo)}</b> <span class="hint">${prs.length} open</span></td></tr>` +
          prs.map((p) => prRow(p, { me, showRepo: false, reviewing })).join(''),
      )
      .join('');
  } else {
    body = rows.map((p) => prRow(p, { me, showRepo: true, reviewing })).join('');
  }

  const capped = list.total > list.items.length ? ` · showing the ${list.items.length} most recently updated of ${list.total}` : '';
  const shown = rows.length === list.items.length ? `${rows.length} pull requests` : `${rows.length} of ${list.items.length} pull requests`;
  return `<div class="hint dash-count">${shown}${capped}${codegen}</div>
    <table class="prs"><thead>${head}</thead><tbody>${body}</tbody></table>`;
}

function prRow(p, { me, showRepo, reviewing }) {
  const label = `${p.repo}#${p.number}`;
  const stale = Date.now() - new Date(p.lastActivity.at).getTime() > 7 * 86400_000;
  return `<tr class="pr-row">
    <td class="pr-title">
      <a href="#pr=${esc(p.ref)}">${esc(p.title)}</a>${p.isDraft ? ' <span class="badge">draft</span>' : ''}${p.tags.map((t) => ` <span class="tag ${t}">${t}</span>`).join('')}
      <div class="hint">#${p.number}${reviewing ? ` by ${esc(person(p.author, me))}` : ''} · <span class="branch">${esc(p.headRefName)}</span> → ${esc(p.baseRefName)}
        · <span class="stat-add">+${p.additions}</span> <span class="stat-del">−${p.deletions}</span>
        · <a href="${esc(p.url)}" target="_blank" rel="noopener">GitHub ↗</a></div>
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

function reviewDot(review) {
  return `<span class="dot ${review}" title="${esc(REVIEW_LABELS[review] ?? review)}"></span>`;
}

/** A login as the viewer reads it. */
function person(login, me) {
  if (!login) return 'someone';
  return login === me ? 'you' : login;
}

function renderPrHeader(pr) {
  const closed = pr.state !== 'OPEN' ? `<span class="badge">${esc(pr.state.toLowerCase())}</span> ` : '';
  return `
    <div class="pr-head">
      <div class="row">
        <h2 class="grow">${esc(pr.title)} <span class="hint">#${pr.number}</span></h2>
        <a class="btn small" href="${esc(pr.url)}" target="_blank" rel="noopener">Open on GitHub ↗</a>
      </div>
      <div class="hint">${pr.isDraft ? '<span class="badge">draft</span> ' : ''}${closed}<b>${esc(pr.author ?? 'ghost')}</b> wants to merge
        <code>${esc(pr.headRefName)}</code> into <code>${esc(pr.baseRefName)}</code> · ${esc(pr.repo)} · opened ${relTime(pr.createdAt)} · ${reviewLabel(pr.review)}</div>
      ${pr.body.trim() ? `<details class="pr-body"><summary>Description</summary><div class="msg-body">${md(pr.body)}</div></details>` : ''}
    </div>`;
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
    return;
  }
  const d = el.dataset;
  switch (d.action) {
    case 'pr-kind':
      state.prKind = d.kind;
      storageSet('revu.prKind', d.kind);
      location.hash = d.kind === 'review' ? 'prs=review' : 'prs';
      break;
    case 'pr-sort': {
      const same = state.prSort.key === d.key;
      // Dates start newest first; text columns start A to Z.
      const firstDir = ['title', 'repo'].includes(d.key) ? 'asc' : 'desc';
      state.prSort = { key: d.key, dir: same ? (state.prSort.dir === 'asc' ? 'desc' : 'asc') : firstDir };
      storageSet('revu.prSort', JSON.stringify(state.prSort));
      renderMain();
      break;
    }
    case 'pr-tag':
      state.prTag = d.tag;
      storageSet('revu.prTag', d.tag);
      renderDashboard();
      break;
    case 'pr-group':
      state.prGroup = !state.prGroup;
      storageSet('revu.prGroup', state.prGroup ? 'on' : 'off');
      renderMain();
      break;
    case 'pr-refresh':
      await loadPrs({ force: true });
      break;
    case 'pr-approve': {
      e.preventDefault();
      if (state.busy || !confirm(`Approve ${d.label} on GitHub?`)) return;
      state.busy = true;
      try {
        toast('Approving on GitHub…');
        await api('/api/pr/review/submit', { pr: d.pr, verdict: 'approve', summary: '' });
        toast(`Approved ${d.label}`);
        await loadPrs({ force: true });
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

document.addEventListener('input', (e) => {
  const key = e.target.dataset?.draft;
  if (key) state.drafts[key] = e.target.type === 'checkbox' ? e.target.checked : e.target.type === 'radio' ? e.target.value : e.target.value;
  if (e.target.id === 'pr-filter') {
    state.prFilter = e.target.value;
    renderDashboard();
  }
  if (e.target.id === 'repo-filter') {
    state.repoFilter = e.target.value;
    renderSidebar();
  }
});

document.addEventListener('keydown', (e) => {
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
  const es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
  const live = $('#live');
  es.onopen = () => live.classList.add('on');
  es.onerror = () => live.classList.remove('on');
  let diffTimer = null;
  let reposTimer = null;
  es.onmessage = (msg) => {
    const { repo } = JSON.parse(msg.data);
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

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), 4000);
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
//   #pr=owner/repo/123    one pull request
//   #local, #repo=<id>    uncommitted changes in a worktree

function parseRoute() {
  const raw = location.hash.slice(1);
  const p = new URLSearchParams(raw);
  if (p.get('pr')) return { view: 'pr', prRef: p.get('pr') };
  if (p.get('repo')) return { view: 'local', repoId: p.get('repo') };
  if (raw === 'local') return { view: 'local' };
  if (p.has('prs')) return { view: 'prs', prKind: p.get('prs') === 'review' ? 'review' : 'authored' };
  return { view: 'prs' };
}

/** Drop everything tied to the diff on screen, before showing a different repo or pull request. */
function resetDiffState() {
  state.data = null;
  state.loadError = null;
  lastDiff = '';
  state.composer = null;
  state.reviewOpen = false;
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
  if (changed) resetDiffState();
  render();

  try {
    if (state.view === 'prs') {
      if (!state.prLists[state.prKind] || isStale(state.prLists[state.prKind])) await loadPrs();
      else renderMain();
    } else if (state.view === 'pr') {
      if (!state.prLists[state.prKind]) loadPrs();
      await refresh({ repos: false });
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

/** GitHub has no push channel here, so PR views poll while the tab is visible and catch up on focus. */
function pollGitHub() {
  if (document.visibilityState !== 'visible' || state.busy) return;
  if (state.view === 'pr' && !state.composer) refresh({ repos: false });
  if (state.view === 'prs') {
    const list = state.prLists[state.prKind];
    if (!list || isStale(list)) loadPrs();
    else renderDashboard();
  }
}

if (!token) {
  $('#main').innerHTML = `<p class="empty">Open the URL printed by <code>revu serve</code>; it includes the access token.</p>`;
} else {
  window.addEventListener('hashchange', applyRoute);
  document.addEventListener('visibilitychange', pollGitHub);
  setInterval(pollGitHub, PR_POLL_MS);
  applyRoute();
  connect();
}
