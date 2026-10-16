// Manual smoke test against a repo where a human opened t_0001 and t_0002 on pricing.py:
//   node test/mcp-smoke.mjs <repo-dir>
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const dir = process.argv[2];
async function connect(name) {
  const client = new Client({ name: 'smoke', version: '0' });
  await client.connect(new StdioClientTransport({ command: 'node', args: [new URL('../bin/revu.ts', import.meta.url).pathname, 'mcp', '--as', name], cwd: dir }));
  return client;
}
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  return (r.isError ? 'ERROR: ' : '') + r.content[0].text;
};

const claude = await connect('claude');
console.log('tools:', (await claude.listTools()).tools.map((t) => t.name).join(', '));
console.log('\n== get_diff (head)\n' + (await call(claude, 'get_diff', { file: 'pricing.py' })).split('\n').slice(0, 12).join('\n'));
console.log('\n== reply + mark addressed\n' + (await call(claude, 'reply', { thread_id: 't_0001', body: 'Moved tax into a new `with_tax()` applied after discount.', mark_addressed: true })).split('\n')[0]);
console.log('\n== claude tries to resolve adam\'s thread\n' + (await call(claude, 'set_status', { thread_id: 't_0002', status: 'resolved' })));

const reviewer = await connect('claude-reviewer');
const start = await call(reviewer, 'start_review');
const reviewId = /r_\d+/.exec(start)[0];
console.log('\n== reviewer: ' + start);
console.log(await call(reviewer, 'add_comment', { file: 'pricing.py', line: 1, body: 'Name this for the jurisdiction it applies to.', suggestion: 'NY_SALES_TAX_RATE = 0.08', review_id: reviewId }).then((t) => t.split('\n')[0]));
console.log('claude sees pending?', (await call(claude, 'list_threads')).includes('t_0003'));
console.log(await call(reviewer, 'submit_review', { review_id: reviewId, verdict: 'comment', summary: 'One naming nit.' }));
console.log('\n== claude inbox\n' + (await call(claude, 'inbox')).split('\n').slice(0, 4).join('\n'));
console.log('\n== bad line\n' + (await call(reviewer, 'add_comment', { file: 'pricing.py', line: 500, body: 'x' })));
await claude.close();
await reviewer.close();
