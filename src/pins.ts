import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Views of the web UI saved under a name: where it was (the URL fragment) and the search
 * and grouping on screen. Kept on disk rather than in one browser, so every browser that
 * opens revu sees the same pins. They open live, not as snapshots.
 */

export interface Pin {
  id: string;
  name: string;
  /** The URL fragment, e.g. "#prs=authored&graph=acme/app/1". */
  hash: string;
  /** What was in the search box. */
  filter: string;
  /** How the list was grouped, or null where the page has no grouping. */
  group: string | null;
  createdAt: string;
  /** When it was last pointed at another view. */
  updatedAt?: string;
}

export type PinInput = Pick<Pin, 'name' | 'hash' | 'filter' | 'group'>;

export const PINS_FILE = join(homedir(), '.config', 'revu', 'pins.json');
const MAX_PINS = 200;
const GROUPS = ['repo', 'branch', 'none', 'distance'];

export class PinError extends Error {}

export class PinStore {
  private readonly file: string;
  /** Writes run one at a time, so two quick changes cannot lose each other. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(file = PINS_FILE) {
    this.file = file;
  }

  async list(): Promise<Pin[]> {
    const text = await readFile(this.file, 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return '[]';
      throw err;
    });
    try {
      const pins = JSON.parse(text);
      if (Array.isArray(pins)) return pins;
    } catch {
      // fall through
    }
    throw new PinError(`${this.file} is not a JSON list of pins`);
  }

  add(input: PinInput): Promise<Pin> {
    return this.change((pins) => {
      if (pins.length >= MAX_PINS) throw new PinError(`at most ${MAX_PINS} pins`);
      const pin: Pin = { id: randomUUID(), ...checked(input), createdAt: new Date().toISOString() };
      return { pins: [...pins, pin], result: pin };
    });
  }

  rename(id: string, name: string): Promise<Pin> {
    return this.change((pins) => {
      const pin = pins.find((p) => p.id === id);
      if (!pin) throw new PinError('no such pin');
      pin.name = checkName(name);
      return { pins, result: pin };
    });
  }

  /** Point a pin at another view, keeping its name and id. */
  update(id: string, view: Omit<PinInput, 'name'>): Promise<Pin> {
    return this.change((pins) => {
      const pin = pins.find((p) => p.id === id);
      if (!pin) throw new PinError('no such pin');
      Object.assign(pin, checked({ ...view, name: pin.name }), { name: pin.name, updatedAt: new Date().toISOString() });
      return { pins, result: pin };
    });
  }

  remove(id: string): Promise<void> {
    return this.change((pins) => ({ pins: pins.filter((p) => p.id !== id), result: undefined }));
  }

  private change<T>(fn: (pins: Pin[]) => { pins: Pin[]; result: T }): Promise<T> {
    const run = this.queue.then(async () => {
      const { pins, result } = fn(await this.list());
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify(pins, null, 2)}\n`);
      await rename(tmp, this.file);
      return result;
    });
    this.queue = run.catch(() => {});
    return run;
  }
}

function checkName(name: unknown): string {
  if (typeof name !== 'string' || !name.trim()) throw new PinError('a pin needs a name');
  if (name.length > 200) throw new PinError('pin names are at most 200 characters');
  return name.trim();
}

function checked(input: Partial<PinInput>): PinInput {
  const { hash, filter, group } = input;
  if (typeof hash !== 'string' || !hash.startsWith('#') || hash.length > 4000) throw new PinError('a pin needs the page fragment, starting with #');
  if (filter !== undefined && (typeof filter !== 'string' || filter.length > 500)) throw new PinError('the search is at most 500 characters');
  if (group !== undefined && group !== null && !GROUPS.includes(group)) throw new PinError(`group must be one of ${GROUPS.join(', ')}`);
  return { name: checkName(input.name), hash, filter: filter ?? '', group: group ?? null };
}
