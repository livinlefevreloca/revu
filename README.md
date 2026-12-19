# revu

Review uncommitted changes in a GitHub-style web UI, and hand the threads to a
local Claude Code session through the file system and an MCP server. Claude can
reply, mark threads addressed, apply suggestions, and write reviews of its own.

```
browser ──HTTP/SSE──▶ revu serve ─┐
                                  ├──▶ <repo>/.git/revu/   (JSON, lock, REVIEW.md)
Claude Code ──stdio──▶ revu mcp ──┤
UserPromptSubmit ──▶ revu hook ───┘
```

## Install

Requires Node 23.6+; it runs the TypeScript directly, so there is no build step.

```sh
cd ~/Projects/personal/revu
npm install
npm link                                   # puts `revu` on PATH

claude mcp add -s user revu -- revu mcp    # tools for every Claude Code session
mkdir -p ~/.claude/skills && cp -r claude/skills/revu ~/.claude/skills/   # the revu skill (also /revu)
```

To have new review activity appear in Claude's context automatically, add the hook to
`~/.claude/settings.json`:

```json
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "revu hook" }] }]
  }
}
```

## Use

```sh
revu serve ~/Projects/albert            # every repo and worktree under the directory
```

Open the printed URL; it lands on your pull requests (see below), with **Local
changes** one tab over. It asks for a password first; see [Sign-in](#sign-in).

- Hover a line and click **+** to comment. **Add single comment** posts immediately;
  **Start a review** collects comments privately until you **Submit review**.
- **Suggest change** attaches replacement text for the line; anyone can **Apply** it.
- **Local changes** lists repositories by name with their git worktrees nested under them,
  wherever the worktrees are on disk. The top bar shows `repo/worktree` for the open one.
- Click **Repositories** or **Files** in the sidebar to fold that section; the browser remembers it.
- The page updates live as files or threads change.

## Sign-in

The web UI needs a password, the same way the health and security scan dashboards do.
`src/auth.ts` is the Node side of `~/Projects/scan-common/scan_common/auth.py` and reads
the same files, so that module's CLI manages revu's password:

```sh
cd ~/Projects/scan-common
python3.13 -m scan_common.auth set-password ~/.config/revu     # prompts twice, at least 12 characters
python3.13 -m scan_common.auth copy-password ~/Projects/security-scan ~/.config/revu   # or reuse a scan's
python3.13 -m scan_common.auth rotate-secret ~/.config/revu    # sign every browser out
```

None of these need a restart. Until a password is set, every page leads to one that shows
the first command.

- `~/.config/revu/data/auth/` holds the scrypt hash and the secret that signs cookies.
- A session lasts 30 days. Changing the password ends every session; **Sign out** ends this browser's.
- After 5 failed attempts in 15 minutes a client gets 429. Attempts are logged without the password.

`revu mcp`, `revu hook` and the CLI read the files directly and need no sign-in.

## Pinned views

The address of a PR list or connected view holds its search, grouping, **Open only**, tag and
sort, so a refresh or a copied link opens it the same way, and so does a pin.
Connected and selected-only views are kept once fetched, in `~/.config/revu/graph-cache.json`,
so they open at once; the page says how old they are, and **Refresh** fetches them again.

**Pinned** in the top bar saves the page you are on under a name: a PR list with its search
and grouping, a set of connected PRs, one PR, or a worktree's changes. Open, rename or
remove pins from the same menu; ↻ points a pin at the view on screen, keeping its name. A pin opens the view live, not a snapshot. Pins are kept in
`~/.config/revu/pins.json`, so every browser sees the same ones.

## Pull requests

The front page is a dashboard of your open GitHub pull requests across every
repository, read through the `gh` CLI (run `gh auth login` once; revu stores no
token). Each row shows when the PR was opened, the last activity on it and who
did what, whether it is approved, who is tagged to review it, and its checks.
Click a column header to sort by it; **Group by repository** groups rows by repo,
with groups in the order of their top row. **Review requested** lists PRs
waiting on your review (by name or through a team), with an **Approve** button
on each. Code-gen PRs, the ones opened by bot accounts, are left out and only
counted, with a link to them on GitHub. Two filters narrow the list:

- **Migrations**: the PR changes a Django migration (`migrations/NNNN_*.py`).
- **Replication**: the PR touches `replication/` or `albert_pgreplicator/`, is a
  hand-written change in looker or albert-dbt-analytics-transforms, or asks
  `codeowners-replication` to review.

The search box looks through everything about the listed PRs: title, repo, number, branches,
people (logins and real names), description, comments, reviews, commit messages, changed
files, labels, milestone and linked issues. Every word has to appear somewhere in the PR;
put a phrase in quotes. When the match is not on the row itself, the row shows where it is.
The text loads in the background after each list and is reloaded only for PRs that changed.

**Group by** puts rows together by repository or by branch name, which lines up one
change made across several repos. Tick PRs, or a whole group from its header, and a
set of buttons in the top bar acts on the selection. It survives switching tabs and filters.

- **Copy links** copies every selected PR's GitHub link, one per line.
- **Show only selected** opens a view of just those PRs, loaded fresh, so merged ones show
  too. It has its own address, so pin it to come back to that set.
- **Show connected PRs** lists every PR linked to the selection, in any repo of the same
  owner, whether open, merged or closed, and says why each is there. PRs are linked when one
  mentions the other in its description, comments or reviews, or when their branch names
  are the same. The list has three sections: **Immediate** (what you selected), **One link
  away** and **Two links away**, which finds all PRs that refer to the same PR. **Links away**
  in its header changes how far it looks, from 1 to 3; two is the default. **Group by** can switch it to repository or branch. A PR with more than 25
  links is listed but not followed, unless you started from it. The limits are in `src/graph.ts`.
- **Request review** asks a person or team to review every selected open PR, after you
  confirm; merged and closed ones are skipped, and it says which PRs GitHub refused.
- **Actions** approves, marks ready for review, or closes the selected PRs, after you confirm
  the list. Each skips PRs it does not apply to (approve skips yours, ready skips non-drafts,
  all skip merged and closed) and reports any GitHub refused. There is no bulk merge.
- **Select same branch** adds the PRs in the list with the same branch names.

Last activity ignores bots, so it shows the last thing a person did.

These rules live in `~/.config/revu/config.json`, read on every refresh; any
key you leave out keeps its default:

```json
{
  "bots": ["devops-albert-cicd", "devops-albert", "albert-atlantisbot"],
  "migrationPaths": ["(^|/)migrations/\\d{4}_[^/]*\\.py$"],
  "replicationPaths": ["(^|/)replication/", "(^|/)albert_pgreplicator/"],
  "replicationRepos": ["meetalbert/looker", "meetalbert/albert-dbt-analytics-transforms"],
  "replicationTeams": ["codeowners-replication"]
}
```

GitHub App accounts and `*[bot]` logins always count as bots.

Clicking a PR opens it in revu's diff view, in PR mode, with its files in the sidebar and
**Copy link** in the header for its GitHub link. There, what you write
posts to GitHub:

- **Add single comment** posts the comment right away.
- **Start a review** creates your pending review on GitHub. Its comments stay
  private (they also show as pending in GitHub's own UI) until you **Submit
  review** with Comment, Approve or Request changes.
- **+ Request review** under the title asks people or teams to review: search by name or
  login, or pick from GitHub's suggestions and the people who review your other PRs. The
  × on a pending reviewer withdraws the request. GitHub notifies the people asked.
- Replies post immediately; **Resolve conversation** resolves the GitHub thread.
- Suggestions become GitHub ```` ```suggestion ```` blocks. They are applied on
  GitHub, which commits to the branch; revu does not apply them in PR mode.

GitHub allows one pending review per person, so while you have one, line
comments join it. Approving or requesting changes on your own PR is not offered,
since GitHub refuses it. The dashboard refreshes every minute while visible; an
open PR polls on the same schedule.

In Claude Code, run `/revu`, or just say "address the review". The revu skill
also covers asking Claude to review your changes ("review my unstaged changes").
With the hook installed, Claude already has the new comments in context.

To have Claude review your changes, start a session whose MCP server uses another
name, so its comments are attributed separately:

```sh
claude mcp add revu-reviewer -- revu mcp --as claude-reviewer
```

and ask it to review the unstaged changes with the revu tools.

## Storage

Everything lives under the repository's shared git directory, so it is never
committed, never shows in `git status`, and survives `git clean -fdx`:

```
<repo>/.git/revu/
  worktrees/<worktree-id>/
    threads/t_0001.json       one file per thread
    reviews/r_0001.json       one file per review
    events.jsonl              append-only activity log (drives the inbox and hook)
    meta.json                 id counters, last seen HEAD, per-identity inbox cursors
    REVIEW.md                 generated: open threads and their code, for an LLM to read
  archive/<worktree-id>/<commit>/   resolved threads, moved there when a commit lands
  lock/                       held during writes
```

Each linked worktree gets its own folder because each has its own unstaged diff.
Writes take the lock and replace files atomically, so the web server, any number
of MCP servers and the CLI can run at once.

## Threads

| Status | Meaning | Who sets it |
|---|---|---|
| open | needs attention | anyone; replying to a resolved thread reopens it |
| addressed | "I think I fixed this" | anyone except the thread author |
| resolved | done | the thread author, or any human as an override |

When the thread author replies to an addressed thread, it goes back to open.
**outdated** is a separate flag. It is set when the commented line has changed or
disappeared, and the thread then shows against the original text. Comments anchor
to file content (the line text plus three lines of context), so they follow
their line as code moves and survive a commit.

## MCP tools

`get_diff`, `list_threads`, `get_thread`, `inbox`, `reply`, `set_status`,
`apply_suggestion`, `start_review`, `add_comment`, `submit_review`, `discard_review`.

Every tool takes an optional `path` and defaults to the directory Claude Code was
started in. `get_diff` prints old and new line numbers in columns, so the agent
can pass the right `line` and `side` to `add_comment`. The server captures the
anchor text itself.

## CLI

```
revu show [--all]            open threads for the current worktree
revu diff [--mode head]      the diff with line numbers
revu inbox [--peek]          activity from others since last check
revu reply <id> <msg> [--addressed]
revu status <id> <open|addressed|resolved>
revu comment <file> <line> <msg> [--side old]
```

Every command except `serve` acts as `claude` (an agent) unless `--as` or `--human` is given.

## Development

```sh
npm test                               # node:test suites
npm run typecheck
node test/mcp-smoke.mjs <repo-dir>     # drives the MCP server with a real client
```
