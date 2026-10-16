#!/usr/bin/env node
import { main } from '../src/cli.ts';
import { ReviewError } from '../src/store.ts';

try {
  const code = await main(process.argv.slice(2));
  // serve and mcp keep running; every other command exits with its code.
  if (code >= 0) process.exitCode = code;
} catch (err) {
  process.stderr.write(err instanceof ReviewError ? `${err.message}\n` : `${(err as Error).stack}\n`);
  process.exitCode = 1;
}
