import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { PrGraph } from './graph.ts';

/**
 * Connected and selected-only views take GitHub several seconds to build, so each result is
 * kept, in memory and on disk, until someone asks for it fresh. Pinned views then open at once,
 * even after a restart; the page shows how old the result is and has a Refresh button.
 */

export const GRAPH_CACHE_FILE = join(homedir(), '.config', 'revu', 'graph-cache.json');
const MAX_ENTRIES = 100;
const SAVE_DELAY_MS = 1000;

export class GraphCache {
  private readonly file: string;
  private entries = new Map<string, PrGraph>();
  private loaded: Promise<void> | null = null;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(file = GRAPH_CACHE_FILE) {
    this.file = file;
  }

  static key(refs: string[], depth: number): string {
    return `${depth} ${refs.join(',')}`;
  }

  async get(key: string): Promise<PrGraph | undefined> {
    await this.load();
    return this.entries.get(key);
  }

  async set(key: string, graph: PrGraph): Promise<void> {
    await this.load();
    this.entries.delete(key); // re-inserting keeps the map in last-use order
    this.entries.set(key, graph);
    while (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
    this.scheduleSave();
  }

  /** Write now; for tests and shutdown. */
  async flush(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(Object.fromEntries(this.entries)));
    await rename(tmp, this.file);
  }

  private load(): Promise<void> {
    // A missing or unreadable file just means an empty cache.
    this.loaded ??= readFile(this.file, 'utf8').then(
      (text) => {
        const saved = JSON.parse(text);
        if (saved && typeof saved === 'object') this.entries = new Map(Object.entries(saved));
      },
      () => {},
    ).catch(() => {});
    return this.loaded;
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush().catch((err) => console.error(`revu: saving ${this.file} failed: ${(err as Error).message}`));
    }, SAVE_DELAY_MS);
    this.saveTimer.unref();
  }
}
