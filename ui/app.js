// revu web UI: one module, no build step. State lives in `state`; every change
// calls render(), which rebuilds the page from it while keeping drafts and focus.

import hljs from '/vendor/highlight.js';

const params = new URLSearchParams(location.search);
const token = params.get('token') ?? '';

const state = {
  me: null,
  repos: [],
  repoFilter: '',
  repoId: new URLSearchParams(location.hash.slice(1)).get('repo'),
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
  reviewOpen: false,
  /** Set by actions that open a textarea; the next render focuses it once. */
  autofocus: false,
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

/** Load the selected repo's diff; resolves true when it changed and is still the latest request. */
async function loadDiff() {
  const seq = ++diffSeq;
  if (!state.repoId) {
    state.data = null;
    return true;
  }
  const json = await api(`/api/diff?repo=${encodeURIComponent(state.repoId)}&mode=${state.mode}`);
  // A newer request (repo or mode switch) superseded this one while it was in flight.
  if (seq !== diffSeq) return false;
  const raw = JSON.stringify(json);
  if (raw === lastDiff) return false;
  lastDiff = raw;
  state.data = json;
  return true;
}

/**
 * Reload the diff and the repo list in parallel. The repo list runs git status
 * in every repo, so the diff renders as soon as it arrives instead of waiting.
 */
async function refresh({ repos = true, diff = true } = {}) {
  try {
    await Promise.all([
      diff && loadDiff().then((changed) => changed && render()),
      repos && loadRepos().then((changed) => changed && renderChrome()),
    ]);
  } catch (err) {
    toast(err.message);
  }
}

/** Run a mutation, then reload; errors (e.g. a status rule) surface as a toast. */
async function act(path, body, after) {
  if (state.busy) return;
  state.busy = true;
  try {
    await api(path, { repo: state.repoId, ...body });
    after?.();
    render();
    await refresh();
  } catch (err) {
    toast(err.message);
  } finally {
    state.busy = false;
  }
}

// ---------- rendering ----------

function render() {
  const focus = captureFocus();
  renderTopbar();
  renderSidebar();
  renderMain();
  restoreFocus(focus);
}

/** Topbar and sidebar only, for repo-list updates and the review popover. */
function renderChrome() {
  const focus = captureFocus();
  renderTopbar();
  renderSidebar();
  restoreFocus(focus);
}

function renderTopbar() {
  const repo = state.repos.find((r) => r.id === state.repoId);
  $('#repo-title').innerHTML = repo
    ? `<b>${esc(repo.name)}</b>${repo.branch ? ` · ${esc(repo.branch)}` : ''} <span class="hint">${esc(repo.path)}</span>`
    : '';
  document.querySelectorAll('[data-action=mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === state.mode));

  const pending = state.data?.pendingReview;
  const pendingCount = pending ? state.data.threads.filter((t) => t.reviewId === pending.id).length : 0;
  const label = pending ? `Finish review <span class="count">${pendingCount}</span>` : 'Review changes';
  $('#review-slot').innerHTML =
    `<button class="btn ${pending ? 'primary' : ''}" data-action="review-toggle" ${state.repoId ? '' : 'disabled'}>${label} ▾</button>` +
    (state.reviewOpen ? reviewPopover(pending, pendingCount) : '');
}

function reviewPopover(pending, count) {
  const verdict = state.drafts['review-verdict'] ?? 'comment';
  const radio = (value, title, desc) => `
    <label><input type="radio" name="verdict" value="${value}" data-draft="review-verdict" ${verdict === value ? 'checked' : ''}/>
      <span>${title}<small>${desc}</small></span></label>`;
  return `
    <div class="popover">
      <h3>${pending ? `Finish your review (${count} pending comment${count === 1 ? '' : 's'})` : 'Review these changes'}</h3>
      <textarea data-draft="review-summary" placeholder="Leave a summary (optional)">${esc(state.drafts['review-summary'] ?? '')}</textarea>
      <div class="verdicts">
        ${radio('comment', 'Comment', 'General feedback without a verdict.')}
        ${radio('approve', 'Approve', 'Good to go.')}
        ${radio('request_changes', 'Request changes', 'Feedback that must be addressed.')}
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
  const filter = state.repoFilter.toLowerCase();
  const repos = state.repos.filter((r) => !filter || r.name.toLowerCase().includes(filter) || (r.branch ?? '').toLowerCase().includes(filter));
  $('#repos').innerHTML =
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
      .join('');

  const files = state.data ? fileEntries() : [];
  $('#files').innerHTML = files.length
    ? `<div class="section-label">Files</div>` +
      files
        .map(({ path, diff, threads }) => {
          const open = threads.filter((t) => t.status !== 'resolved').length;
          const { add, del } = diff ? lineStats(diff) : { add: 0, del: 0 };
          return `<button class="side-item" data-action="jump" data-file="${esc(path)}" title="${esc(path)}">
            <span class="name">${esc(basename(path))} <span class="sub">${esc(dirname(path))}</span></span>
            ${open ? `<span class="count open">${open}</span>` : ''}
            ${add ? `<span class="stat-add">+${add}</span>` : ''}${del ? `<span class="stat-del">−${del}</span>` : ''}</button>`;
        })
        .join('')
    : '';
}

function renderMain() {
  const main = $('#main');
  if (!state.repoId) {
    main.innerHTML = `<p class="empty">No git repositories found under the served directories.</p>`;
    return;
  }
  if (!state.data) return;
  const files = fileEntries();
  const reviews = state.data.reviews.filter((r) => r.state === 'submitted' && (r.summary || r.verdict !== 'comment'));
  const reviewBar = reviews.length
    ? `<div class="reviews-bar">${reviews
        .slice(-5)
        .map(
          (r) => `<div class="review-card ${r.verdict}"><b>${esc(r.author)}</b> ${verdictText(r.verdict)} · <span class="hint">${esc(r.id)} · ${ago(r.submittedAt)}</span>${
            r.summary ? `<div class="msg-body">${md(r.summary)}</div>` : ''
          }</div>`,
        )
        .join('')}</div>`
    : '';
  main.innerHTML =
    reviewBar +
    (files.length
      ? files.map(renderFile).join('')
      : `<p class="empty">No ${state.mode === 'head' ? 'uncommitted' : 'unstaged'} changes in this worktree.</p>`);
}

/** Files with a diff, plus files that only have threads left (e.g. after a commit). */
function fileEntries() {
  const { files, threads } = state.data;
  const byFile = groupBy(threads, (t) => t.file);
  const entries = files.map((diff) => ({ path: diff.path, diff, threads: byFile.get(diff.path) ?? [] }));
  for (const [path, ts] of byFile) {
    if (!files.some((f) => f.path === path) && ts.some((t) => t.status !== 'resolved')) entries.push({ path, diff: null, threads: ts });
  }
  return entries;
}

function renderFile({ path, diff, threads }) {
  const collapsed = state.collapsedFiles.has(path);
  const placed = new Set();
  let body = '';
  if (!collapsed) {
    if (diff && diff.binary) body = `<div class="note">Binary or too large to display.</div>`;
    else if (diff) body = renderTable(path, diff, threads, placed);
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
    <section class="file ${collapsed ? 'collapsed' : ''}" id="file-${cssId(path)}">
      <div class="file-head">
        <button class="icon-btn" data-action="collapse" data-file="${esc(path)}" title="Collapse">${collapsed ? '▸' : '▾'}</button>
        <span class="path">${esc(path)}${diff?.oldPath ? ` <span class="hint">← ${esc(diff.oldPath)}</span>` : ''}</span>
        ${diff ? `<span class="badge">${esc(diff.status)}</span>` : `<span class="badge">no changes</span>`}
        ${add ? `<span class="stat-add">+${add}</span>` : ''}${del ? `<span class="stat-del">−${del}</span>` : ''}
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
      rows.push(`<tr class="line ${l.kind}">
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
      <textarea data-draft="${esc(key)}" placeholder="Leave a comment" data-autofocus>${esc(state.drafts[key] ?? '')}</textarea>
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
        <button class="btn" data-action="compose-submit" data-mode="single">Add single comment</button>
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
  if (folded) {
    return `<div class="thread folded" data-action="expand" data-thread="${t.id}">
      <div class="thread-head">${pills}<span class="grow"><b>${esc(first.author)}</b>: ${esc(first.body)}</span><span>${t.id} · resolved by ${esc(t.resolvedBy ?? '?')} · show</span></div></div>`;
  }

  const lineText = t.snippet && t.location.line ? t.snippet.lines[t.location.line - t.snippet.start] : null;
  const messages = t.messages
    .map(
      (m) => `
      <div class="msg">
        <div class="msg-head"><b>${esc(m.author)}</b>${m.authorKind === 'agent' ? '<span class="agent-tag">agent</span>' : ''} · ${ago(m.at)} · ${m.id}</div>
        <div class="msg-body">${md(m.body)}</div>
        ${m.suggestion !== null ? renderSuggestion(t, m, lineText) : ''}
      </div>`,
    )
    .join('');

  const snippet =
    showSnippet || t.location.outdated
      ? `<div class="outdated-snippet">${t.location.outdated ? `Originally on line ${t.anchor.line}: ` : ''}${esc(t.anchor.text)}</div>`
      : '';

  const me = state.me.name;
  const isAuthor = t.author === me;
  const canResolve = isAuthor || state.me.kind === 'human';
  const statusButtons = [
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
    : replying
      ? `<textarea data-draft="${esc(key)}" placeholder="Reply" data-autofocus>${esc(state.drafts[key] ?? '')}</textarea>
         <div class="row">${statusButtons}<span class="grow"></span>
           ${!isAuthor && t.status === 'open' ? `<label class="check"><input type="checkbox" data-draft="${esc(key)}:addressed" ${state.drafts[`${key}:addressed`] ? 'checked' : ''}/> Mark addressed</label>` : ''}
           <button class="btn" data-action="reply-cancel" data-thread="${t.id}">Cancel</button>
           <button class="btn primary" data-action="reply" data-thread="${t.id}">Reply</button></div>`
      : `<button class="reply-stub" data-action="reply-open" data-thread="${t.id}">Reply…</button><div class="row">${statusButtons}</div>`;

  return `
    <div class="thread" id="thread-${t.id}">
      <div class="thread-head">${pills}<span class="grow">${t.id} · ${where}${t.reviewId ? ` · ${t.reviewId}` : ''}</span></div>
      ${snippet}${messages}
      <div class="thread-foot">${reply}</div>
    </div>`;
}

function renderSuggestion(t, m, lineText) {
  const canApply = t.anchor.side === 'new' && !t.location.outdated && t.location.line;
  return `
    <div class="suggestion">
      <div class="suggestion-head"><span>Suggested change</span>
        ${canApply ? `<button class="btn blue" data-action="apply" data-thread="${t.id}" data-message="${m.id}">Apply suggestion</button>` : '<span class="hint">outdated</span>'}</div>
      ${lineText !== null ? `<pre class="old">${esc(lineText)}</pre>` : ''}
      <pre class="new">${esc(m.suggestion)}</pre>
    </div>`;
}

// ---------- events ----------

document.addEventListener('click', async (e) => {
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
    case 'repo':
      state.repoId = d.repo;
      state.composer = null;
      location.hash = `repo=${encodeURIComponent(d.repo)}`;
      await refresh({ repos: false });
      $('#main').scrollTop = 0;
      break;
    case 'mode':
      state.mode = d.mode;
      storageSet('revu.mode', d.mode);
      await refresh({ repos: false });
      break;
    case 'jump':
      state.collapsedFiles.delete(d.file);
      render();
      document.getElementById(`file-${cssId(d.file)}`)?.scrollIntoView({ block: 'start' });
      break;
    case 'collapse':
      state.collapsedFiles.has(d.file) ? state.collapsedFiles.delete(d.file) : state.collapsedFiles.add(d.file);
      render();
      break;
    case 'compose':
      state.composer = { file: d.file, line: Number(d.line), side: d.side };
      state.autofocus = true;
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
      state.autofocus = true;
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
  const verdict = state.drafts['review-verdict'] ?? 'comment';
  const summary = state.drafts['review-summary'] ?? '';
  let reviewId = state.data.pendingReview?.id;
  try {
    // A review with only a summary or verdict has no pending review yet; start one to submit.
    if (!reviewId) reviewId = (await api('/api/review/start', { repo: state.repoId })).id;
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
    if (repo === state.repoId) {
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
      ? document.querySelector('[data-autofocus]')
      : null;
  state.autofocus = false;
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
  const blocks = String(text).split(/```(?:\w*)\n?([\s\S]*?)```/g);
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

if (!token) {
  $('#main').innerHTML = `<p class="empty">Open the URL printed by <code>revu serve</code>; it includes the access token.</p>`;
} else {
  // The repo list decides which repo is selected, so it has to land before the first diff.
  loadRepos()
    .then(() => (renderChrome(), refresh({ repos: false })))
    .catch((err) => toast(err.message));
  connect();
}
