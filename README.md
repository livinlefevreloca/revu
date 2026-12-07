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
changes** one tab over. The token in the URL is stored in `~/.config/revu/token`, so the
URL keeps working across restarts.

- Hover a line and click **+** to comment. **Add single comment** posts immediately;
  **Start a review** collects comments privately until you **Submit review**.
- **Suggest change** attaches replacement text for the line; anyone can **Apply** it.
- The page updates live as files or threads change.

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

Clicking a PR opens it in revu's diff view, in PR mode. There, what you write
posts to GitHub:

- **Add single comment** posts the comment right away.
- **Start a review** creates your pending review on GitHub. Its comments stay
  private (they also show as pending in GitHub's own UI) until you **Submit
  review** with Comment, Approve or Request changes.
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
