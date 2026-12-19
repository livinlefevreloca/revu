import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { GraphCache } from '../src/graph-cache.ts';
import type { PrGraph } from '../src/graph.ts';

const graph = (n: number) => ({ starts: [`a/b/${n}`], items: [], edges: [], fetchedAt: `t${n}` }) as unknown as PrGraph;
const file = () => join(mkdtempSync(join(tmpdir(), 'revu-cache-')), 'graph-cache.json');

test('keeps results across restarts', async () => {
  const path = file();
  const cache = new GraphCache(path);
  const key = GraphCache.key(['a/b/1', 'a/b/2'], 2);
  assert.equal(await cache.get(key), undefined);
  await cache.set(key, graph(1));
  await cache.flush();
  assert.deepEqual(await new GraphCache(path).get(key), graph(1));
  assert.notEqual(GraphCache.key(['a/b/1'], 2), GraphCache.key(['a/b/1'], 3));
});

test('drops the least recently stored past 100', async () => {
  const cache = new GraphCache(file());
  for (let i = 0; i < 101; i++) await cache.set(GraphCache.key([`a/b/${i}`], 2), graph(i));
  assert.equal(await cache.get(GraphCache.key(['a/b/0'], 2)), undefined);
  assert.ok(await cache.get(GraphCache.key(['a/b/100'], 2)));
});

test('a broken file is an empty cache', async () => {
  const path = file();
  writeFileSync(path, '{oops');
  assert.equal(await new GraphCache(path).get('x'), undefined);
});
