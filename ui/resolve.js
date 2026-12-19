// Merge conflict resolver: a full-page view over one worktree stopped mid-merge.
// Choices live in this page until written (w), then a file is staged as resolved (m).
// Keys follow Vim and vimdiff where there is a match: j/k and ]c/[c move between
// conflicts, J/K between files, o/t/b/a take a side, e edits, :w writes, :q leaves.

let ctx = null;

const rs = {
  repoId: null,
  data: null,
  error: null,
  fileIdx: 0,
  conflictIdx: 0,
  /** path -> Map(conflict index -> choice); a choice is 'ours' | 'theirs' | 'both' | 'both-rev' | 'base' | { text } */
  choices: new Map(),
  /** path -> JSON of the segments the choices were made against; a change on disk drops them. */
  seen: new Map(),
  /** Undo stack of { path, idx, prev }. */
  undo: [],
  editing: false,
  /** Keys typed so far toward a multi-key command (gg, ]c, [c) or a :command. */
  pending: '',
  command: null,
  help: false,
  busy: false,
  /** path -> head diff text, for reviewing files with no markers left. */
  diffs: new Map(),
};

const CHOICE_LABELS = { ours: 'ours', theirs: 'theirs', both: 'ours, then theirs', 'both-rev': 'theirs, then ours', base: 'base' };

/** Wire the resolver to app.js: api, esc, toast, and a way to re-render the page. */
export function initResolver(context) {
  ctx = context;
  window.addEventListener('keydown', onKey, true);
}

export async function openResolver(repoId) {
  if (rs.repoId !== repoId) {
    Object.assign(rs, { repoId, data: null, error: null, fileIdx: 0, conflictIdx: 0, undo: [], editing: false, pending: '', command: null });
    rs.choices.clear();
    rs.seen.clear();
    rs.diffs.clear();
  }
  await load();
}

/** A live update for a worktree: reload when it is the one being resolved. */
export function resolverEvent(repoId) {
  if (ctx.view() === 'resolve' && repoId === rs.repoId) load();
}

async function load() {
  const id = rs.repoId;
  try {
    const data = await ctx.api(`/api/conflicts?repo=${encodeURIComponent(id)}`);
    if (id !== rs.repoId) return;
    for (const f of data.files) {
      const key = JSON.stringify(f.segments);
      if (rs.seen.get(f.path) !== key) {
        rs.choices.delete(f.path);
        rs.diffs.delete(f.path);
      }
      rs.seen.set(f.path, key);
    }
    rs.data = data;
    rs.error = null;
    rs.fileIdx = Math.min(rs.fileIdx, Math.max(0, data.files.length - 1));
    clampConflict();
  } catch (err) {
    rs.error = err.message;
  }
  // A re-render would replace the edit box and lose what is being typed.
  if (ctx.view() === 'resolve' && !rs.editing) ctx.render();
}

const file = () => rs.data?.files[rs.fileIdx] ?? null;
const conflictsOf = (f) => (f ? f.segments.filter((s) => s.kind === 'conflict') : []);
const choicesOf = (f) => {
  if (!rs.choices.has(f.path)) rs.choices.set(f.path, new Map());
  return rs.choices.get(f.path);
};

function clampConflict() {
  const n = conflictsOf(file()).length;
  rs.conflictIdx = Math.min(Math.max(rs.conflictIdx, 0), Math.max(0, n - 1));
}

function linesFor(seg, choice) {
  if (choice === 'ours') return seg.ours;
  if (choice === 'theirs') return seg.theirs;
  if (choice === 'both') return [...seg.ours, ...seg.theirs];
  if (choice === 'both-rev') return [...seg.theirs, ...seg.ours];
  if (choice === 'base') return seg.base ?? [];
  return choice.text === '' ? [] : choice.text.split('\n');
}

/** The file with every chosen block replaced; blocks with no choice keep their markers. */
function build(f) {
  const choices = choicesOf(f);
  const out = [];
  let i = 0;
  for (const seg of f.segments) {
    if (seg.kind === 'text') out.push(...seg.lines);
    else {
      const c = choices.get(i++);
      out.push(...(c ? linesFor(seg, c) : seg.raw));
    }
  }
  return out.join('\n') + (f.trailingNewline && out.length ? '\n' : '');
}

// ---------- actions ----------

function choose(choice) {
  const f = file();
  const seg = conflictsOf(f)[rs.conflictIdx];
  if (!seg) return;
  if (choice === 'base' && !seg.base) return ctx.toast('No base in this conflict: git wrote it without diff3 markers');
  const choices = choicesOf(f);
  rs.undo.push({ path: f.path, idx: rs.conflictIdx, prev: choices.get(rs.conflictIdx) });
  if (choice === null) choices.delete(rs.conflictIdx);
  else choices.set(rs.conflictIdx, choice);
  // Like vimdiff after a diffget, move on to the next undecided conflict in the file.
  if (choice !== null) {
    const next = conflictsOf(f).findIndex((_, i) => i > rs.conflictIdx && !choices.has(i));
    if (next >= 0) rs.conflictIdx = next;
  }
  ctx.render();
}

function undo() {
  const last = rs.undo.pop();
  if (!last) return ctx.toast('Nothing to undo');
  const choices = rs.choices.get(last.path) ?? new Map();
  if (last.prev === undefined) choices.delete(last.idx);
  else choices.set(last.idx, last.prev);
  rs.choices.set(last.path, choices);
  rs.fileIdx = Math.max(0, rs.data.files.findIndex((f) => f.path === last.path));
  rs.conflictIdx = last.idx;
  ctx.render();
}

function move(delta) {
  const files = rs.data?.files ?? [];
  if (!files.length) return;
  const n = conflictsOf(file()).length;
  const next = rs.conflictIdx + delta;
  if (next >= 0 && next < n) rs.conflictIdx = next;
  else moveFile(delta, delta < 0);
  ctx.render();
  scrollToActive();
}

function moveFile(delta, toLast = false) {
  const files = rs.data?.files ?? [];
  if (!files.length) return;
  rs.fileIdx = (rs.fileIdx + delta + files.length) % files.length;
  rs.conflictIdx = toLast ? conflictsOf(file()).length - 1 : 0;
  clampConflict();
}

function startEdit() {
  const f = file();
  const seg = conflictsOf(f)[rs.conflictIdx];
  if (!seg) return;
  rs.editing = true;
  ctx.render();
  const ta = document.querySelector('#rs-edit');
  if (ta) {
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
}

function finishEdit() {
  const ta = document.querySelector('#rs-edit');
  rs.editing = false;
  if (ta) choose({ text: ta.value.replace(/\n$/, '') });
  else ctx.render();
}

async function write({ mark = false, next = false } = {}) {
  const f = file();
  if (!f || f.note || rs.busy) return;
  const content = build(f);
  rs.busy = true;
  try {
    if (choicesOf(f).size) await ctx.api('/api/conflicts/save', { repo: rs.repoId, path: f.path, content });
    if (mark) {
      await ctx.api('/api/conflicts/mark', { repo: rs.repoId, path: f.path });
      ctx.toast(`Marked ${f.path} resolved`);
    } else ctx.toast(`Wrote ${f.path}`);
    rs.choices.delete(f.path);
    rs.seen.delete(f.path);
    if (next) moveFile(1);
  } catch (err) {
    ctx.toast(err.message);
  } finally {
    rs.busy = false;
  }
  await load();
}

async function post(path, body, confirmText) {
  if (rs.busy || (confirmText && !confirm(confirmText))) return null;
  rs.busy = true;
  ctx.render();
  try {
    const r = await ctx.api(path, body);
    if (r?.message) ctx.toast(r.message);
    return r;
  } catch (err) {
    ctx.toast(err.message);
    return null;
  } finally {
    rs.busy = false;
    await load();
  }
}

/** Buttons in the resolver, dispatched from app.js's click handler. */
export async function resolverAction(action) {
  const repo = { repo: rs.repoId };
  if (action === 'rs-claude') {
    const files = (rs.data?.files ?? []).filter((f) => f.conflicts > 0).length;
    const r = await post('/api/conflicts/claude', repo, `Have Claude resolve the markers in ${files} file${files === 1 ? '' : 's'}? It can read the worktree and edit only those files.`);
    if (r) ctx.toast('Claude is resolving the conflicts; this page updates when it finishes');
  } else if (action === 'rs-claude-stop') await post('/api/conflicts/claude/stop', repo);
  else if (action === 'rs-finish') {
    const op = rs.data?.operation ?? 'merge';
    const r = await post('/api/conflicts/finish', repo, op === 'merge' ? 'Commit the merge? Nothing is pushed.' : `Continue the ${op}?`);
    if (r) location.hash = `repo=${encodeURIComponent(rs.repoId)}`;
  } else if (action === 'rs-abort') {
    const r = await post('/api/conflicts/abort', repo, `Abort the ${rs.data?.operation ?? 'merge'}? Every resolution so far is lost.`);
    if (r) location.hash = `repo=${encodeURIComponent(rs.repoId)}`;
  } else if (action === 'rs-write') await write();
  else if (action === 'rs-mark') await write({ mark: true });
  else if (action === 'rs-help') {
    rs.help = !rs.help;
    ctx.render();
  }
}

/** Clicks on a file or a conflict select it. */
export function resolverSelect(fileIdx, conflictIdx) {
  if (fileIdx !== undefined) rs.fileIdx = Number(fileIdx);
  rs.conflictIdx = conflictIdx === undefined ? 0 : Number(conflictIdx);
  clampConflict();
  ctx.render();
}

// ---------- keys ----------

function runCommand(cmd) {
  rs.command = null;
  const c = cmd.trim();
  if (c === 'w') write();
  else if (c === 'wq' || c === 'x') write({ mark: true, next: true });
  else if (c === 'q' || c === 'q!') location.hash = `repo=${encodeURIComponent(rs.repoId)}`;
  else if (/^\d+$/.test(c)) {
    rs.conflictIdx = Number(c) - 1;
    clampConflict();
  } else if (c) ctx.toast(`Not a resolver command: :${c}`);
  ctx.render();
}

function onKey(e) {
  if (ctx.view() !== 'resolve') return;
  const t = e.target;
  if (t.id === 'rs-edit') {
    // Esc in the edit box keeps the text as this conflict's resolution, like leaving insert mode.
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      finishEdit();
    }
    return;
  }
  if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || e.metaKey || e.ctrlKey || e.altKey) return;
  if (!rs.data) return;

  if (rs.command !== null) {
    e.preventDefault();
    if (e.key === 'Enter') runCommand(rs.command);
    else if (e.key === 'Escape') rs.command = null;
    else if (e.key === 'Backspace') rs.command = rs.command ? rs.command.slice(0, -1) : null;
    else if (e.key.length === 1) rs.command += e.key;
    ctx.render();
    return;
  }

  const key = rs.pending + e.key;
  const handled = () => {
    e.preventDefault();
    rs.pending = '';
  };
  switch (key) {
    case 'j':
    case ']c':
      handled();
      return move(1);
    case 'k':
    case '[c':
      handled();
      return move(-1);
    case 'J':
      handled();
      moveFile(1);
      return ctx.render();
    case 'K':
      handled();
      moveFile(-1);
      return ctx.render();
    case 'gg':
      handled();
      rs.conflictIdx = 0;
      return ctx.render();
    case 'G':
      handled();
      rs.conflictIdx = conflictsOf(file()).length - 1;
      clampConflict();
      return ctx.render();
    case 'o':
      handled();
      return choose('ours');
    case 't':
      handled();
      return choose('theirs');
    case 'b':
      handled();
      return choose('both');
    case 'B':
      handled();
      return choose('both-rev');
    case 'a':
      handled();
      return choose('base');
    case 'x':
      handled();
      return choose(null);
    case 'u':
      handled();
      return undo();
    case 'e':
    case 'i':
    case 'c':
      handled();
      return startEdit();
    case 'w':
      handled();
      return write();
    case 'm':
      handled();
      return write({ mark: true });
    case ':':
      handled();
      rs.command = '';
      return ctx.render();
    case '?':
      handled();
      rs.help = !rs.help;
      return ctx.render();
    case 'Escape':
      handled();
      rs.help = false;
      return ctx.render();
  }
  // Start of a two-key command: g (gg), ] and [ (]c, [c).
  if (['g', ']', '['].includes(e.key) && !rs.pending) {
    e.preventDefault();
    rs.pending = e.key;
    return;
  }
  rs.pending = '';
}

function scrollToActive() {
  document.querySelector('.rs-conflict.active')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

// ---------- rendering ----------

const CONTEXT = 3;

export function renderResolver(main) {
  const { esc } = ctx;
  if (rs.error && !rs.data) {
    main.innerHTML = `<p class="empty">${esc(rs.error)}</p>`;
    return;
  }
  if (!rs.data) {
    main.innerHTML = `<p class="empty">Loading conflicts…</p>`;
    return;
  }
  const d = rs.data;
  const back = `<a class="btn small" href="#repo=${encodeURIComponent(rs.repoId)}">Local changes</a>`;
  if (!d.operation) {
    main.innerHTML = `<div class="rs"><div class="rs-head"><h2 class="grow">No merge in progress</h2>${back}</div>
      <p class="hint">${esc(d.repo.path)} has no merge, rebase or cherry-pick stopped on conflicts.</p></div>`;
    return;
  }

  const job = d.claude;
  const withMarkers = d.files.filter((f) => f.conflicts > 0).length;
  const claudeBtn =
    job?.state === 'running'
      ? `<button class="btn small" data-action="rs-claude-stop">Stop Claude</button>`
      : `<button class="btn small blue" data-action="rs-claude" ${withMarkers && !rs.busy ? '' : 'disabled'} title="Run Claude Code in this worktree; it may only read files and edit the conflicted ones">Resolve with Claude</button>`;
  const finishLabel = d.operation === 'merge' ? 'Commit merge' : `Continue ${d.operation}`;
  const head = `<div class="rs-head">
      <h2 class="grow">Resolving ${esc(d.operation)}${d.theirs ? ` of <code>${esc(d.theirs)}</code>` : ''}${d.branch ? ` into <code>${esc(d.branch)}</code>` : ''}</h2>
      ${claudeBtn}
      <button class="btn small primary" data-action="rs-finish" ${d.files.length || rs.busy ? 'disabled' : ''} title="Every file is marked resolved">${finishLabel}</button>
      <button class="btn small danger" data-action="rs-abort" ${rs.busy ? 'disabled' : ''}>Abort</button>
      ${back}
    </div>
    <div class="hint">${esc(d.repo.path)} · ${d.files.length ? `${d.files.length} unmerged file${d.files.length === 1 ? '' : 's'}` : 'everything is resolved; commit to finish'} · <a href="#" data-action="rs-help">${rs.help ? 'hide keys' : 'keys (?)'}</a></div>`;

  const claudeBox = job
    ? `<div class="rs-claude ${job.state}"><b>Claude ${job.state === 'running' ? 'is resolving' : job.state === 'done' ? 'finished' : 'failed'}</b>
        <span class="hint">${job.files.length} file${job.files.length === 1 ? '' : 's'} · started ${esc(new Date(job.startedAt).toLocaleTimeString())}</span>
        ${job.output ? `<pre>${esc(job.output)}</pre>` : job.state === 'running' ? '<div class="hint">Working… review each file here when it finishes, then mark it resolved.</div>' : ''}</div>`
    : '';

  const help = rs.help
    ? `<div class="rs-help"><table>${[
        ['j  ]c', 'next conflict (on to the next file at the end)'],
        ['k  [c', 'previous conflict'],
        ['J  K', 'next / previous file'],
        ['gg  G  :N', 'first / last / Nth conflict in the file'],
        ['o  t', 'take ours / theirs'],
        ['b  B', 'take both: ours first / theirs first'],
        ['a', 'take the base (common ancestor)'],
        ['e  i  c', 'edit the result by hand; Esc keeps it'],
        ['x  u', 'clear this choice / undo the last one'],
        ['w  :w', 'write the file (blocks with no choice keep their markers)'],
        ['m', 'write and mark resolved (git add)'],
        [':wq  :x', 'write, mark resolved, next file'],
        [':q', 'back to local changes'],
      ]
        .map(([k, v]) => `<tr><td><kbd>${esc(k)}</kbd></td><td>${esc(v)}</td></tr>`)
        .join('')}</table></div>`
    : '';

  const list = d.files
    .map((f, i) => {
      const chosen = rs.choices.get(f.path)?.size ?? 0;
      const state = f.note ? 'manual' : f.conflicts === 0 ? 'clean' : chosen === f.conflicts ? 'decided' : '';
      return `<button class="side-item rs-file ${i === rs.fileIdx ? 'on' : ''} ${state}" data-action="rs-file" data-file-idx="${i}" title="${esc(f.path)}">
        <span class="name">${esc(f.path)}</span>
        <span class="count ${f.conflicts && chosen < f.conflicts ? 'open' : ''}">${f.note ? '!' : f.conflicts ? `${chosen}/${f.conflicts}` : '✓'}</span></button>`;
    })
    .join('');

  const f = file();
  const body = f ? renderFile(f) : `<p class="empty">Nothing left to resolve. ${esc(finishLabel)} to finish.</p>`;
  const cmdline = rs.command !== null ? `<div class="rs-cmd">:${esc(rs.command)}<span class="cursor"></span></div>` : '';

  main.innerHTML = `<div class="rs">${head}${claudeBox}${help}
    <div class="rs-body"><nav class="rs-files">${list}</nav><section class="rs-main">${body}</section></div>${cmdline}</div>`;
  if (rs.editing) {
    const ta = document.querySelector('#rs-edit');
    if (ta && document.activeElement !== ta) ta.focus();
  }
}

function renderFile(f) {
  const { esc } = ctx;
  const title = `<div class="rs-file-head"><b>${esc(f.path)}</b> <span class="hint">${esc(f.status)}</span><span class="grow"></span>
    <button class="btn small" data-action="rs-write" ${f.note || rs.busy ? 'disabled' : ''}>Write (w)</button>
    <button class="btn small primary" data-action="rs-mark" ${f.note || rs.busy ? 'disabled' : ''}>Mark resolved (m)</button></div>`;
  if (f.note) return `${title}<p class="hint">${esc(f.note)}</p>`;
  if (f.conflicts === 0) return `${title}<p class="hint">No conflict markers left. Review what the merge does to this file, then mark it resolved.</p>${renderHeadDiff(f)}`;

  const choices = choicesOf(f);
  const segs = f.segments;
  let ci = -1;
  const parts = segs.map((seg, si) => {
    if (seg.kind === 'text') {
      // Show a few lines of context next to each conflict and fold the rest.
      const before = si > 0 ? seg.lines.slice(0, CONTEXT) : [];
      const after = si < segs.length - 1 ? seg.lines.slice(-CONTEXT) : [];
      if (seg.lines.length <= CONTEXT * 2 + 1 && si > 0 && si < segs.length - 1) return codeLines(seg.lines, 'ctx');
      const hidden = seg.lines.length - before.length - after.length;
      return codeLines(before, 'ctx') + (hidden > 0 ? `<div class="rs-fold">⋯ ${hidden} unchanged line${hidden === 1 ? '' : 's'}</div>` : '') + codeLines(after, 'ctx');
    }
    ci++;
    const active = ci === rs.conflictIdx;
    const choice = choices.get(ci);
    const side = (cls, label, lines) => `<div class="rs-side ${cls}"><div class="rs-label">${esc(label)}</div>${codeLines(lines, cls) || '<div class="rs-empty">(nothing)</div>'}</div>`;
    let inner;
    if (active && rs.editing) {
      const start = choice ? linesFor(seg, choice) : [...seg.ours, ...seg.theirs];
      inner = `<div class="rs-label">Edit the result · Esc keeps it</div><textarea id="rs-edit" class="rs-edit" spellcheck="false" rows="${Math.min(30, start.length + 3)}">${esc(start.join('\n'))}</textarea>`;
    } else if (choice) {
      const label = typeof choice === 'object' ? 'edited by hand' : CHOICE_LABELS[choice];
      inner = `<div class="rs-label">Result: ${esc(label)} <span class="hint">x clears · u undoes</span></div>${codeLines(linesFor(seg, choice), 'result') || '<div class="rs-empty">(nothing)</div>'}`;
    } else {
      inner =
        side('ours', `ours${seg.oursLabel ? ` · ${seg.oursLabel}` : ''}  (o)`, seg.ours) +
        (seg.base ? side('base', `base  (a)`, seg.base) : '') +
        side('theirs', `theirs${seg.theirsLabel ? ` · ${seg.theirsLabel}` : ''}  (t)`, seg.theirs);
    }
    return `<div class="rs-conflict ${active ? 'active' : ''} ${choice ? 'decided' : ''}" data-action="rs-conflict" data-conflict-idx="${ci}">
      <div class="rs-num">conflict ${ci + 1} of ${f.conflicts}</div>${inner}</div>`;
  });
  return `${title}<div class="rs-code">${parts.join('')}</div>`;
}

function codeLines(lines, cls) {
  return lines.map((l) => `<div class="rs-line ${cls}">${ctx.esc(l) || ' '}</div>`).join('');
}

/** For a file with no markers left: what the merge (and the resolution) changes against HEAD. */
function renderHeadDiff(f) {
  const cached = rs.diffs.get(f.path);
  if (cached === undefined) {
    rs.diffs.set(f.path, null);
    ctx
      .api(`/api/diff?repo=${encodeURIComponent(rs.repoId)}&mode=head`)
      .then((d) => {
        const fd = d.files.find((x) => x.path === f.path);
        rs.diffs.set(f.path, fd ? fd.hunks : []);
      })
      .catch((err) => rs.diffs.set(f.path, err.message))
      .finally(() => ctx.view() === 'resolve' && ctx.render());
    return '<p class="hint">Loading the diff…</p>';
  }
  if (cached === null) return '<p class="hint">Loading the diff…</p>';
  if (typeof cached === 'string') return `<p class="hint">${ctx.esc(cached)}</p>`;
  if (!cached.length) return '<p class="hint">The file matches HEAD.</p>';
  return `<div class="rs-code">${cached
    .map(
      (h) =>
        `<div class="rs-fold">${ctx.esc(h.header)}</div>` +
        h.lines.map((l) => `<div class="rs-line ${l.kind === 'add' ? 'theirs' : l.kind === 'del' ? 'ours' : 'ctx'}">${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}${ctx.esc(l.text)}</div>`).join(''),
    )
    .join('')}</div>`;
}
