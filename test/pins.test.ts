import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { PinStore } from '../src/pins.ts';

const store = () => {
  const file = join(mkdtempSync(join(tmpdir(), 'revu-pins-')), 'sub', 'pins.json');
  return { file, pins: new PinStore(file) };
};

test('adds, renames and removes pins, keeping them on disk', async () => {
  const { file, pins } = store();
  assert.deepEqual(await pins.list(), []);
  const a = await pins.add({ name: ' Rook rollout ', hash: '#prs=authored&graph=acme/app/1', filter: 'rook', group: 'distance' });
  const b = await pins.add({ name: 'Review queue', hash: '#prs=review', filter: '', group: 'repo' });
  assert.equal(a.name, 'Rook rollout');
  await pins.rename(a.id, 'Rook');
  await pins.remove(b.id);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(saved.map((p: { name: string; filter: string }) => [p.name, p.filter]), [['Rook', 'rook']]);
  assert.deepEqual(await new PinStore(file).list(), saved);
});

test('changes made at once all land', async () => {
  const { pins } = store();
  await Promise.all(Array.from({ length: 10 }, (_, i) => pins.add({ name: `p${i}`, hash: '#prs', filter: '', group: null })));
  assert.equal((await pins.list()).length, 10);
});

test('refuses bad input and a broken file', async () => {
  const { file, pins } = store();
  for (const bad of [
    { name: '', hash: '#prs' },
    { name: 'x', hash: 'prs' },
    { name: 'x', hash: '#prs', group: 'nope' },
    { name: 'x'.repeat(201), hash: '#prs' },
  ]) {
    await assert.rejects(pins.add(bad as never));
  }
  await assert.rejects(pins.rename('missing', 'x'), /no such pin/);
  await pins.add({ name: 'x', hash: '#prs', filter: '', group: null });
  writeFileSync(file, '{oops');
  await assert.rejects(pins.list(), /not a JSON list/);
});

test('points a pin at another view, keeping its name', async () => {
  const { pins } = store();
  const pin = await pins.add({ name: 'Rollout', hash: '#prs=authored&q=rook', filter: 'rook', group: 'repo' });
  const moved = await pins.update(pin.id, { hash: '#prs=authored&graph=acme/app/1&open=1', filter: '', group: 'distance' });
  assert.deepEqual([moved.id, moved.name, moved.hash, moved.filter, moved.group], [pin.id, 'Rollout', '#prs=authored&graph=acme/app/1&open=1', '', 'distance']);
  assert.ok(moved.updatedAt);
  assert.deepEqual(await pins.list(), [moved]);
  await assert.rejects(pins.update(pin.id, { hash: 'nope', filter: '', group: null }), /starting with #/);
  await assert.rejects(pins.update('missing', { hash: '#prs', filter: '', group: null }), /no such pin/);
});
