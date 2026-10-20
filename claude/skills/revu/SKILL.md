---
name: revu
description: Work with revu, the local code review tool for uncommitted changes. Use when the user asks to address review comments, check or reply to review threads, or review their unstaged or uncommitted changes, or when "New review activity" from revu appears in the conversation. Covers addressing threads, writing reviews with the revu MCP tools, and the rules for thread status.
argument-hint: "[address | review | thread ids or focus]"
---

# revu

revu stores GitHub-style review threads on a worktree's uncommitted changes. The
human comments in a browser; you read and respond through the `revu` MCP tools.
Threads are stored under `<repo>/.git/revu/`, so you don't need the web server running.

Every tool acts on the worktree Claude Code was started in. Pass `path` (any
directory inside the target worktree) to work on a different repo or worktree.

## Pick the workflow

- The user asks you to address, fix, or respond to comments, invokes `/revu` with no
  argument, or the conversation shows "New review activity" → **Address threads**.
- The user asks you to review their changes → **Write a review**.
- The user asks what's open or what the reviewer said → `list_threads` and summarize.
  Don't change any code.

## Address threads

1. Run `list_threads`. It returns open and addressed threads with the current code around
   each line. If the user named thread ids, handle only those.
2. Work through the open threads in file order. For each one:
   - **Clear and correct:** change the code, then `reply` with one line saying what
     changed and set `mark_addressed: true`.
   - **Has a suggestion that is right as written:** call `apply_suggestion` instead of
     editing by hand. It writes the file and marks the thread addressed.
   - **Wrong, ambiguous, or out of scope:** `reply` with your reasoning and leave the
     thread open. Don't change code you disagree with just to close a thread.
   - **Outdated** (the commented line has changed since): check whether the current code
     already deals with it before you act.
3. If several threads are about the same thing, make one coherent change and reply
   on each thread.
4. Finish with a short list for the user: thread id, what you did, what's still open.

Threads marked addressed are waiting for the author's verdict. Leave them alone unless the author has replied to reopen them.

## Write a review

1. Run `get_diff`. Use `mode: "head"` if the user wants staged changes included. Read
   the surrounding code with your normal file tools wherever the diff alone isn't
   enough to judge a change.
2. Run `start_review` and keep the returned `review_id`. Comments in a pending review
   stay private, so the human sees the whole review at once.
3. Call `add_comment` once per finding, with `review_id`:
   - Take `line` from `get_diff`'s columns: the new line number with `side: "new"` for
     added or context lines, or the old line number with `side: "old"` for deleted lines.
   - Put each comment on the line where the problem is. Lead with the problem, then why
     it matters.
   - When the fix replaces that single line, include `suggestion` with the full
     replacement text. It may span several lines, but it always replaces exactly the
     commented line.
   - Comment only on things worth changing: bugs, missing cases, unclear names, dead
     code. Don't comment to praise or to restate what the code does.
4. Call `submit_review` with a verdict and a summary of two or three sentences:
   - `request_changes`: at least one finding must be fixed before the change is done.
   - `approve`: nothing blocking. Minor comments are fine.
   - `comment`: questions or observations only.
5. Tell the user how many comments you left and what the main issues are.

If you want to start over before submitting, `discard_review` deletes the pending review.

If the user sets up a separate reviewer identity
(`claude mcp add revu-reviewer -- revu mcp --as claude-reviewer`), use the
`revu-reviewer` tools so the review isn't attributed to the session writing the code.

## Status rules

| Status | Meaning | Who can set it |
|---|---|---|
| open | needs attention | anyone; a reply to a resolved thread reopens it automatically |
| addressed | "I believe this is fixed" | anyone except the thread's author |
| resolved | done | the thread's author, or any human |

- Never try to resolve a thread someone else opened. The tool refuses, and the
  author needs to check your change first.
- When you opened a thread (in a review you wrote) and the human has fixed it, resolve it
  with `set_status`.
- When the author replies to an addressed thread, it goes back to open.

## Tools

| Tool | Use |
|---|---|
| `get_diff` | Uncommitted diff with old/new line numbers and existing thread markers |
| `list_threads` | Threads with current code; filter by `statuses`, `file`, `author` |
| `get_thread` | One thread's full conversation |
| `inbox` | Activity from others since you last checked; marks it seen (`peek: true` to leave it unseen) |
| `reply` | Reply; `mark_addressed`, optional `suggestion` |
| `set_status` | `open`, `addressed`, `resolved` |
| `apply_suggestion` | Apply a thread's suggestion to the working file |
| `start_review` / `add_comment` / `submit_review` / `discard_review` | Write a review |

If the MCP tools aren't available, use the CLI from the worktree, as identity `claude`:
`revu show`, `revu diff`, `revu inbox`, `revu reply <id> "<msg>" [--addressed]`,
`revu status <id> <status>`, `revu comment <file> <line> "<msg>" [--side old]`.

## Things to know

- Thread ids (`t_0007`) and review ids (`r_0002`) are per worktree.
- When a commit lands, resolved threads are archived. Open threads stay and follow
  their line in the committed code.
- Don't edit `.git/revu/REVIEW.md` or the JSON files directly. Writes go through the
  tools so they're locked and logged.
