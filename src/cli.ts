import { userInfo } from 'node:os';
import { parseArgs } from 'node:util';

import { diffWorktree, worktreeFor } from './git.ts';
import { runMcpServer } from './mcp.ts';
import { renderDiff, renderInbox, renderThread } from './render.ts';
import { serve } from './server.ts';
import { type Actor, ReviewError, STATUSES, type Status, Store } from './store.ts';

const USAGE = `revu: review uncommitted changes in a browser and hand the threads to Claude

  revu serve [dir...] [--port 7707] [--host 127.0.0.1] [--as <name>]
                                                     web UI for every repo under the dirs (default: .);
                                                     --host 0.0.0.0 makes it reachable from other machines
  revu mcp [--as claude]                             stdio MCP server for Claude Code
  revu hook [--as claude]                            UserPromptSubmit hook: print unseen review activity
  revu show [--all]                                  print open threads for this worktree
  revu diff [--mode head]                            print the diff with line numbers
  revu inbox [--peek]                                print activity from others since last check
  revu reply <thread> <message> [--addressed]
  revu status <thread> <open|addressed|resolved>
  revu comment <file> <line> <message> [--side old]

Every command except serve acts as an agent named "claude" unless --as/--human say otherwise.
`;

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      as: { type: 'string' },
      human: { type: 'boolean' },
      port: { type: 'string', default: '7707' },
      host: { type: 'string', default: '127.0.0.1' },
      mode: { type: 'string' },
      all: { type: 'boolean' },
      peek: { type: 'boolean' },
      addressed: { type: 'boolean' },
      side: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, ...args] = positionals;
  if (!command || values.help) {
    process.stdout.write(USAGE);
    return command ? 0 : 1;
  }

  if (command === 'serve') {
    await serve({
      roots: args.length ? args : [process.cwd()],
      port: Number(values.port),
      host: values.host,
      actor: { name: values.as ?? userInfo().username, kind: 'human' },
    });
    return -1;
  }

  const actor: Actor = { name: values.as ?? 'claude', kind: values.human ? 'human' : 'agent' };

  if (command === 'mcp') {
    await runMcpServer(actor, process.cwd());
    return -1;
  }

  if (command === 'hook') return runHook(actor);

  const store = await storeFor(process.cwd());
  switch (command) {
    case 'show': {
      const statuses: Status[] | undefined = values.all ? undefined : ['open', 'addressed'];
      const threads = await store.listThreads(actor, { statuses });
      console.log(threads.length ? threads.map(renderThread).join('\n\n') : 'No open threads.');
      return 0;
    }
    case 'diff': {
      console.log(renderDiff(await diffWorktree(store.wt, values.mode === 'head' ? 'head' : 'unstaged')));
      return 0;
    }
    case 'inbox': {
      console.log(renderInbox(await store.inbox(actor, { peek: values.peek })) || 'Nothing new.');
      return 0;
    }
    case 'reply': {
      const [id, ...words] = args;
      requireArgs(id, words.length);
      console.log(renderThread(await store.reply(actor, id, words.join(' '), { markAddressed: values.addressed })));
      return 0;
    }
    case 'status': {
      const [id, status] = args;
      requireArgs(id, status);
      if (!(STATUSES as readonly string[]).includes(status)) throw new ReviewError(`status must be one of ${STATUSES.join(', ')}`);
      console.log(renderThread(await store.setStatus(actor, id, status as Status)));
      return 0;
    }
    case 'comment': {
      const [file, line, ...words] = args;
      requireArgs(file, line, words.length);
      const side = values.side === 'old' ? 'old' : 'new';
      console.log(renderThread(await store.addComment(actor, { file, line: Number(line), side, body: words.join(' ') })));
      return 0;
    }
    default:
      process.stderr.write(`unknown command: ${command}\n\n${USAGE}`);
      return 1;
  }
}

/**
 * Claude Code passes the hook a JSON payload on stdin that includes the session's
 * cwd. Whatever we print is added to the prompt's context. Any failure is
 * swallowed: a review tool must never block the user from talking to Claude.
 */
async function runHook(actor: Actor): Promise<number> {
  try {
    const input = JSON.parse((await readStdin()) || '{}') as { cwd?: string };
    const wt = await worktreeFor(input.cwd ?? process.cwd());
    if (!wt) return 0;
    const text = renderInbox(await new Store(wt).inbox(actor));
    if (text) console.log(text);
  } catch (err) {
    process.stderr.write(`revu hook: ${(err as Error).message}\n`);
  }
  return 0;
}

async function storeFor(dir: string): Promise<Store> {
  const wt = await worktreeFor(dir);
  if (!wt) throw new ReviewError(`${dir} is not inside a git repository`);
  return new Store(wt);
}

function requireArgs(...values: unknown[]): void {
  if (values.some((v) => !v)) throw new ReviewError(`missing arguments\n\n${USAGE}`);
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}
