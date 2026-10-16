---
description: Address open revu review threads on the uncommitted changes in this worktree
argument-hint: "[thread ids or focus]"
---

Address the open review threads on this worktree's uncommitted changes. $ARGUMENTS

1. Call the revu `list_threads` tool (or run `revu show` if the MCP server is unavailable) to read every open thread with its current code.
2. For each open thread, in file order:
   - If the request is clear and correct, change the code, then `reply` with a one-line summary of what changed and `mark_addressed: true`.
   - If you disagree or the request is ambiguous, `reply` explaining why and leave it open. Do not change the code for it.
   - If the thread has a suggestion that is right as written, `apply_suggestion` instead of editing by hand.
3. Never resolve a thread someone else opened; the author does that after checking your change.
4. Finish with a short list: thread id, what you did, and anything left open for the reviewer.
