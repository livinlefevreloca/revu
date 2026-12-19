import { createHmac, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';

/**
 * Password sign-in: one user, a password, and a signed session cookie.
 *
 * This is the Node side of ~/Projects/scan-common/scan_common/auth.py, which the
 * health and security scan dashboards use. The files under <home>/data/auth/ have
 * the same format, so its CLI sets, copies and rotates revu's password too:
 *
 *   password  "scrypt$<n>$<r>$<p>$<salt b64>$<hash b64>", never the password itself
 *   secret    random hex that signs session cookies
 *
 * A cookie is "<issued>.<expires>.<HMAC-SHA256>". Its key is derived from the secret
 * and the password hash, so changing either signs everyone out. Until a password is
 * set, nothing but the sign-in page is served, and that page says how to set one.
 */

export const SESSION_SECONDS = 30 * 24 * 3600;
export const MAX_FAILURES = 5;
export const FAILURE_WINDOW = 15 * 60;
const MIN_PASSWORD = 12;
const MAX_PASSWORD = 1024;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const LOGIN_BODY_MAX = 4096;
const COOKIE = 'revu_session';
const LOGIN_PATH = '/login';
const LOGOUT_PATH = '/logout';
const CSS_PATH = '/auth/login.css';
const PAGE_CSP = "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

const LOGIN_CSS = `:root { --bg: #ffffff; --panel: #f6f8fa; --fg: #1f2328; --muted: #59636e; --border: #d1d9e0; --accent: #0969da;
  --danger: #cf222e; color-scheme: light dark; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #0d1117; --panel: #151b23; --fg: #e6edf3; --muted: #9198a1; --border: #3d444d; --accent: #4493f8;
    --danger: #f85149; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg);
  font: 14px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif; }
main { max-width: 360px; margin: 72px auto; padding: 20px; background: var(--panel); border: 1px solid var(--border);
  border-radius: 6px; }
h1 { margin: 0 0 16px; font-size: 18px; }
label { display: block; margin-bottom: 4px; font-weight: 600; }
input[type=password] { display: block; width: 100%; padding: 6px 10px; font: inherit; color: var(--fg);
  background: var(--bg); border: 1px solid var(--border); border-radius: 6px; }
input[type=password]:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
button { margin-top: 12px; padding: 5px 14px; font: inherit; font-weight: 600; color: #fff; background: #1f883d;
  border: 0; border-radius: 6px; cursor: pointer; }
.err { margin: 0 0 12px; color: var(--danger); }
.note { color: var(--muted); }
.hidden { display: none; }
pre { margin: 0; padding: 10px; font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap;
  word-break: break-all; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; }
`;

export interface AuthOptions {
  log?: (message: string) => void;
  /** How long a failed sign-in waits before it is answered. */
  failDelayMs?: number;
  /** Seconds since the epoch. */
  clock?: () => number;
}

export class Auth {
  readonly home: string;
  private readonly log: (message: string) => void;
  private readonly failDelayMs: number;
  private readonly clock: () => number;
  /** Times of recent failed sign-ins, by client address. */
  private readonly failures = new Map<string, number[]>();

  constructor(home: string, opts: AuthOptions = {}) {
    this.home = home;
    this.log = opts.log ?? ((message) => console.log(`${new Date().toISOString()} ${message}`));
    this.failDelayMs = opts.failDelayMs ?? 1000;
    this.clock = opts.clock ?? (() => Date.now() / 1000);
  }

  /**
   * Answer the sign-in routes and refuse requests without a session. Resolves true
   * when it has sent the response, false to let the request through.
   */
  async gate(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname;
    const read = req.method === 'GET' || req.method === 'HEAD';

    if (path === CSS_PATH && read) {
      send(res, 200, LOGIN_CSS, { 'content-type': 'text/css', 'cache-control': 'public, max-age=3600' });
      return true;
    }
    if (path === LOGIN_PATH) {
      if (req.method === 'POST') await this.postLogin(req, res);
      else if (!read) sendError(res, 405, 'method not allowed');
      else {
        const next = safeNext(url.searchParams.get('next'));
        if (await this.authenticated(req)) redirect(res, next);
        else await this.loginPage(res, 200, next);
      }
      return true;
    }
    if (path === LOGOUT_PATH) {
      redirect(res, LOGIN_PATH, cookieHeader(req, '', 0));
      return true;
    }
    if (!(await this.authenticated(req))) {
      if (read && !path.startsWith('/api/')) redirect(res, `${LOGIN_PATH}?next=${encodeURIComponent(safeNext(req.url))}`);
      else sendError(res, 401, 'signed out: sign in from another tab, then try again');
      return true;
    }
    // SameSite=Lax still sends the cookie from other apps on this host, so writes check the origin too.
    if (!read && !sameOrigin(req)) {
      sendError(res, 403, 'cross-origin request');
      return true;
    }
    return false;
  }

  /** Whether a password is set. */
  async configured(): Promise<boolean> {
    return (await this.load()).key !== null;
  }

  private async authenticated(req: IncomingMessage): Promise<boolean> {
    const { key } = await this.load();
    return key !== null && verifySession(key, cookieValue(req), this.clock());
  }

  /** Read per request, so changing the password or the secret needs no restart. */
  private async load(): Promise<{ stored: string | null; key: Buffer | null }> {
    const [stored, secret] = await Promise.all(['password', 'secret'].map((name) => readTrimmed(join(this.home, 'data', 'auth', name))));
    return { stored, key: stored && secret ? sessionKey(secret, stored) : null };
  }

  private async postLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { stored, key } = await this.load();
    if (!key) return this.loginPage(res, 503, '/');
    const client = clientIp(req);
    if (!sameOrigin(req)) {
      this.log(`revu sign-in refused from ${client}: cross-origin`);
      return sendError(res, 403, 'cross-origin sign-in');
    }
    const form = new URLSearchParams(await readForm(req));
    const next = safeNext(form.get('next'));
    const now = this.clock();
    const recent = (this.failures.get(client) ?? []).filter((t) => now - t < FAILURE_WINDOW);
    if (recent.length >= MAX_FAILURES) {
      this.log(`revu sign-in refused from ${client}: too many failures`);
      const wait = Math.ceil(recent[0] + FAILURE_WINDOW - now);
      return this.loginPage(res, 429, next, 'Too many failed attempts. Try again later.', { 'retry-after': String(wait) });
    }
    // Counted before the slow hash, so parallel guesses cannot slip past the limit.
    recent.push(now);
    this.failures.set(client, recent);
    if (await verifyPassword(form.get('password') ?? '', stored)) {
      this.failures.delete(client);
      this.log(`revu sign-in from ${client}`);
      return redirect(res, next, cookieHeader(req, signSession(key, now), SESSION_SECONDS));
    }
    this.log(`revu failed sign-in from ${client} (${recent.length} in ${FAILURE_WINDOW / 60} min)`);
    await new Promise((resolve) => setTimeout(resolve, this.failDelayMs));
    return this.loginPage(res, 401, next, 'Wrong password.');
  }

  /** The sign-in form, or how to set a password when there is none. */
  private async loginPage(res: ServerResponse, status: number, next: string, error = '', headers: Record<string, string> = {}): Promise<void> {
    let content: string;
    if (await this.configured()) {
      // No action attribute: the form posts to the current URL, which keeps the #fragment
      // naming the page to open. The redirect after sign-in then carries it back to the app.
      content = `${error && `<p class="err" role="alert">${esc(error)}</p>`}<form method="post">
<input type="hidden" name="next" value="${esc(next)}">
<input class="hidden" type="text" name="username" value="revu" autocomplete="username" tabindex="-1" aria-hidden="true">
<label for="password">Password</label>
<input id="password" type="password" name="password" autocomplete="current-password" required autofocus>
<button type="submit">Sign in</button></form>`;
    } else {
      status = 503;
      content = `<p class="err">No password is set, so revu is closed.</p>
<p class="note">On the Mac Mini, run this and choose a password of at least ${MIN_PASSWORD} characters, then reload this page:</p>
<pre>${esc(setPasswordCommand(this.home))}</pre>`;
    }
    const page = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in · revu</title>
<link rel="stylesheet" href="${CSS_PATH}"></head><body><main><h1>revu</h1>${content}</main></body></html>`;
    send(res, status, page, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PAGE_CSP, ...headers });
  }
}

export function setPasswordCommand(home: string): string {
  return `cd ~/Projects/scan-common && ~/.local/bin/python3.13 -m scan_common.auth set-password ${home}`;
}

/** Check a password against a stored hash. A malformed hash never matches. */
export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  const parts = stored?.split('$') ?? [];
  if (parts.length !== 6 || parts[0] !== 'scrypt' || password.length > MAX_PASSWORD) return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  const salt = Buffer.from(parts[4], 'base64');
  const want = Buffer.from(parts[5], 'base64');
  if (want.length < 16) return false;
  try {
    const got = await new Promise<Buffer>((resolve, reject) =>
      scrypt(password, salt, want.length, { N, r, p, maxmem: SCRYPT_MAXMEM }, (err, key) => (err ? reject(err) : resolve(key))),
    );
    return timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

export function sessionKey(secret: string, storedHash: string): Buffer {
  return createHmac('sha256', secret).update(`session\0${storedHash}`).digest();
}

export function signSession(key: Buffer, now: number, lifetime = SESSION_SECONDS): string {
  const body = `${Math.floor(now)}.${Math.floor(now) + lifetime}`;
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
}

export function verifySession(key: Buffer, value: string | null, now: number): boolean {
  const match = /^(\d{1,12})\.(\d{1,12})\.([\w-]{43})$/.exec(value ?? '');
  if (!match) return false;
  const want = createHmac('sha256', key).update(`${match[1]}.${match[2]}`).digest('base64url');
  if (!timingSafeEqual(Buffer.from(match[3]), Buffer.from(want))) return false;
  const [issued, expires] = [Number(match[1]), Number(match[2])];
  // Allow a minute of clock skew on the issue time.
  return issued <= now + 60 && now < expires && expires - issued <= SESSION_SECONDS;
}

/** The value if it is a path on this site, else "/". Never a sign-in or sign-out page. */
export function safeNext(value: string | null | undefined): string {
  // Browsers read "/\evil" as "//evil"; control characters can split headers.
  if (!value || value.length > 2000 || !/^\/(?!\/)[^\\\x00-\x1f\x7f]*$/.test(value)) return '/';
  const path = value.split(/[?#]/)[0];
  return path === LOGIN_PATH || path === LOGOUT_PATH ? '/' : value;
}

/** A browser's Origin must match the host it reached: Apache's X-Forwarded-Host, or Host when direct. */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = (header(req, 'x-forwarded-host') || req.headers.host || '').split(',')[0].trim();
  return URL.canParse(origin) && new URL(origin).host === host;
}

function fromLoopback(req: IncomingMessage): boolean {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
}

/** The last X-Forwarded-For hop when Apache (on loopback) is the peer; earlier hops came from the client. */
function clientIp(req: IncomingMessage): string {
  const forwarded = fromLoopback(req) ? header(req, 'x-forwarded-for').split(',').at(-1)!.trim() : '';
  return forwarded || (req.socket.remoteAddress ?? 'unknown');
}

function cookieValue(req: IncomingMessage): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, value] = part.trim().split('=', 2);
    if (name === COOKIE) return value ?? null;
  }
  return null;
}

function cookieHeader(req: IncomingMessage, value: string, maxAge: number): string {
  const https = fromLoopback(req) && header(req, 'x-forwarded-proto').split(',').at(-1)!.trim().toLowerCase() === 'https';
  return `${COOKIE}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax${https ? '; Secure' : ''}`;
}

function header(req: IncomingMessage, name: string): string {
  const value = req.headers[name];
  return (Array.isArray(value) ? value.join(',') : value) ?? '';
}

async function readForm(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= LOGIN_BODY_MAX) chunks.push(chunk);
  }
  return size <= LOGIN_BODY_MAX ? Buffer.concat(chunks).toString('utf8') : '';
}

/** The file's trimmed text, or null when it is missing or empty. Other errors surface. */
async function readTrimmed(path: string): Promise<string | null> {
  try {
    return (await readFile(path, 'utf8')).trim() || null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function redirect(res: ServerResponse, location: string, cookie?: string): void {
  send(res, 303, '', { location, ...(cookie ? { 'set-cookie': cookie } : {}) });
}

function sendError(res: ServerResponse, status: number, error: string): void {
  send(res, status, JSON.stringify({ error }), { 'content-type': 'application/json' });
}

function send(res: ServerResponse, status: number, content: string, headers: Record<string, string>): void {
  // same-origin, not no-referrer: the latter makes browsers send "Origin: null" with the form.
  res.writeHead(status, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', ...headers });
  res.end(content);
}

function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
