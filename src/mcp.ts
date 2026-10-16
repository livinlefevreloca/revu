import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { type DiffMode, diffWorktree, worktreeFor } from './git.ts';
import { renderDiff, renderInbox, renderReviewLine, renderThread } from './render.ts';
import { type Actor, ReviewError, STATUSES, type Status, Store, type ThreadView, VERDICTS } from './store.ts';

const pathParam = z
  .string()
  .optional()
  .describe('Any directory inside the git worktree to use. Defaults to the directory Claude Code was started in.');

const statusEnum = z.enum(STATUSES);

const ACTIVE: Status[] = ['open', 'addressed'];

/**
 * Stdio MCP server exposing review threads to an agent. Every call acts as one
 * identity, so an implementing session and a reviewing session can run side by
 * side with different names.
 */
export async function runMcpServer(actor: Actor, defaultDir: string): Promise<void> {
  const server = new McpServer({ name: 'revu', version: '0.1.0' });

  const storeFor = async (path?: string): Promise<Store> => {
    const wt = await worktreeFor(path ?? defaultDir);
    if (!wt) throw new ReviewError(`${path ?? defaultDir} is not inside a git repository; pass path`);
    return new Store(wt);
  };

  server.registerTool(
    'get_diff',
    {
      description:
        'Uncommitted changes in the worktree with old/new line numbers, the same diff the human sees in the revu UI. Read this before reviewing.',
      inputSchema: {
        path: pathParam,
        file: z.string().optional().describe('Only this repo-relative file.'),
        mode: z
          .enum(['unstaged', 'head'])
          .optional()
          .describe('"unstaged" (default): working tree vs index. "head": everything since the last commit, staged included.'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ path, file, mode }) =>
      run(async () => {
        const store = await storeFor(path);
        const files = (await diffWorktree(store.wt, (mode ?? 'unstaged') as DiffMode)).filter((f) => !file || f.path === file);
        const threads = groupByFile(await store.listThreads(actor, { statuses: ACTIVE }));
        return renderDiff(files, threads);
      }),
  );

  server.registerTool(
    'list_threads',
    {
      description:
        'Review threads with the current code around each anchored line. Defaults to open and addressed threads.',
      inputSchema: {
        path: pathParam,
        statuses: z.array(statusEnum).optional(),
        file: z.string().optional(),
        author: z.string().optional().describe('Only threads opened by this name.'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ path, statuses, file, author }) =>
      run(async () => {
        const store = await storeFor(path);
        const threads = (await store.listThreads(actor, { statuses: statuses ?? ACTIVE, file })).filter(
          (t) => !author || t.author === author,
        );
        return threads.length ? threads.map(renderThread).join('\n\n') : 'No matching threads.';
      }),
  );

  server.registerTool(
    'get_thread',
    {
      description: 'One thread with its full conversation and the current code around its line.',
      inputSchema: { path: pathParam, thread_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ path, thread_id }) => run(async () => renderThread(await (await storeFor(path)).getThread(actor, thread_id))),
  );

  server.registerTool(
    'inbox',
    {
      description:
        'Reviews, comments, replies and status changes from others since you last checked. Marks them seen unless peek is true.',
      inputSchema: { path: pathParam, peek: z.boolean().optional() },
    },
    async ({ path, peek }) =>
      run(async () => renderInbox(await (await storeFor(path)).inbox(actor, { peek })) || 'Nothing new.'),
  );

  server.registerTool(
    'reply',
    {
      description:
        'Reply to a thread. Set mark_addressed once you have changed the code to deal with it. Replying to a resolved thread reopens it.',
      inputSchema: {
        path: pathParam,
        thread_id: z.string(),
        body: z.string(),
        mark_addressed: z.boolean().optional(),
        suggestion: z.string().optional().describe('Replacement text for the anchored line, offered with an Apply button.'),
      },
    },
    async ({ path, thread_id, body, mark_addressed, suggestion }) =>
      run(async () =>
        renderThread(
          await (await storeFor(path)).reply(actor, thread_id, body, { markAddressed: mark_addressed, suggestion }),
        ),
      ),
  );

  server.registerTool(
    'set_status',
    {
      description:
        'Change a thread status. Only the thread author resolves; others mark it addressed; anyone reopens ("open").',
      inputSchema: { path: pathParam, thread_id: z.string(), status: statusEnum },
    },
    async ({ path, thread_id, status }) =>
      run(async () => renderThread(await (await storeFor(path)).setStatus(actor, thread_id, status))),
  );

  server.registerTool(
    'apply_suggestion',
    {
      description: 'Replace the anchored line in the working file with a suggestion from the thread, then mark it addressed.',
      inputSchema: {
        path: pathParam,
        thread_id: z.string(),
        message_id: z.string().optional().describe('Which message\'s suggestion (e.g. "m1"). Defaults to the latest one.'),
      },
    },
    async ({ path, thread_id, message_id }) =>
      run(async () => renderThread(await (await storeFor(path)).applySuggestion(actor, thread_id, message_id))),
  );

  server.registerTool(
    'start_review',
    {
      description:
        'Start (or resume) your pending review. Comments added to it stay private until submit_review, so the other side sees the whole review at once.',
      inputSchema: { path: pathParam },
    },
    async ({ path }) =>
      run(async () => {
        const review = await (await storeFor(path)).startReview(actor);
        return `Pending review ${review.id}. Add comments with add_comment(review_id: "${review.id}"), then submit_review.`;
      }),
  );

  server.registerTool(
    'add_comment',
    {
      description:
        'Open a thread on a line. Use line numbers from get_diff. With review_id the comment joins your pending review; without it, it is posted immediately.',
      inputSchema: {
        path: pathParam,
        file: z.string().describe('Repo-relative path.'),
        line: z.number().int().positive(),
        side: z
          .enum(['new', 'old'])
          .optional()
          .describe('"new" (default) for lines in the working file; "old" for deleted lines, using the old line number.'),
        body: z.string(),
        suggestion: z.string().optional().describe('Replacement text for this line, offered with an Apply button.'),
        review_id: z.string().optional(),
      },
    },
    async ({ path, file, line, side, body, suggestion, review_id }) =>
      run(async () =>
        renderThread(
          await (await storeFor(path)).addComment(actor, { file, line, side, body, suggestion, reviewId: review_id }),
        ),
      ),
  );

  server.registerTool(
    'submit_review',
    {
      description: 'Publish your pending review with a verdict and an optional summary.',
      inputSchema: {
        path: pathParam,
        review_id: z.string(),
        verdict: z.enum(VERDICTS),
        summary: z.string().optional(),
      },
    },
    async ({ path, review_id, verdict, summary }) =>
      run(async () => {
        const review = await (await storeFor(path)).submitReview(actor, review_id, verdict, summary);
        return `Submitted.\n${renderReviewLine(review)}`;
      }),
  );

  server.registerTool(
    'discard_review',
    {
      description: 'Delete your pending review and all of its comments.',
      inputSchema: { path: pathParam, review_id: z.string() },
      annotations: { destructiveHint: true },
    },
    async ({ path, review_id }) =>
      run(async () => {
        await (await storeFor(path)).discardReview(actor, review_id);
        return `Discarded ${review_id}.`;
      }),
  );

  await server.connect(new StdioServerTransport());
}

/** Turn a handler's text into a tool result; rule violations come back as tool errors the agent can read. */
async function run(fn: () => Promise<string>) {
  try {
    return { content: [{ type: 'text' as const, text: await fn() }] };
  } catch (err) {
    if (!(err instanceof ReviewError)) console.error(err);
    return { content: [{ type: 'text' as const, text: (err as Error).message }], isError: true };
  }
}

function groupByFile(threads: ThreadView[]): Map<string, ThreadView[]> {
  const map = new Map<string, ThreadView[]>();
  for (const t of threads) map.set(t.file, [...(map.get(t.file) ?? []), t]);
  return map;
}
