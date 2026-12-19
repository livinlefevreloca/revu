import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { type IncomingHttpHeaders, createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';

import { Auth, FAILURE_WINDOW, MAX_FAILURES, SESSION_SECONDS, safeNext, sessionKey, signSession, verifyPassword, verifySession } from '../src/auth.ts';

const PASSWORD = 'correct horse battery';
// hash_password(PASSWORD) from scan_common/auth.py, whose CLI writes the file revu reads.
const FROM_PYTHON = 'scrypt$32768$8$1$9UEB/bTzh8//dTuc+XqIWA==$LsE8FHM6h3K3c09/3NPCp4LMPK6k0iiSL96xjqG/bBA=';

function hash(password: string): string {
  const salt = Buffer.from('0123456789abcdef');
  return `scrypt$1024$8$1$${salt.toString('base64')}$${scryptSync(password, salt, 32, { N: 1024, r: 8, p: 1 }).toString('base64')}`;
}

function setFile(home: string, name: 'password' | 'secret', text: string): void {
  mkdirSync(join(home, 'data', 'auth'), { recursive: true });
  writeFileSync(join(home, 'data', 'auth', name), `${text}\n`);
}

/** The gate in front of a tiny app, over real HTTP. */
async function app(t: TestContext, configured = true) {
  const home = mkdtempSync(join(tmpdir(), 'revu-auth-'));
  if (configured) {
    setFile(home, 'password', hash(PASSWORD));
    setFile(home, 'secret', 's1');
  }
  const clock = { now: 1_800_000_000 };
  const logs: string[] = [];
  const auth = new Auth(home, { log: (m) => logs.push(m), failDelayMs: 0, clock: () => clock.now });
  const server = createServer(async (req, res) => {
    if (!(await auth.gate(req, res, new URL(req.url ?? '/', 'http://localhost')))) res.end('diff');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    rmSync(home, { recursive: true });
  });
  const send = (method: string, path: string, headers: Record<string, string> = {}, body = '') =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = request({ port: (server.address() as AddressInfo).port, host: '127.0.0.1', method, path, headers, agent: false }, (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (d) => (text += d));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
      });
      req.on('error', reject).end(body);
    });
  const login = (password: string, next = '/', headers: Record<string, string> = {}) =>
    send('POST', '/login', headers, new URLSearchParams({ password, next }).toString());
  const cookie = async () => (await login(PASSWORD)).headers['set-cookie']![0].split(';')[0];
  return { home, clock, logs, send, login, cookie };
}

test('verifies hashes written by scan_common, and refuses malformed ones', async () => {
  assert.equal(await verifyPassword(PASSWORD, FROM_PYTHON), true);
  assert.equal(await verifyPassword(`${PASSWORD}x`, FROM_PYTHON), false);
  for (const bad of [null, '', 'plain', 'scrypt$1$2$3', 'scrypt$1024$8$1$AA==$', 'md5$1$1$1$AA==$AA==', FROM_PYTHON.replace('32768', 'x')]) {
    assert.equal(await verifyPassword(PASSWORD, bad), false, String(bad));
  }
});

test('session cookies expire, resist tampering and have a capped life', () => {
  const key = sessionKey('s1', 'h1');
  const value = signSession(key, 1000);
  assert.equal(verifySession(key, value, 1000 + SESSION_SECONDS - 1), true);
  assert.equal(verifySession(key, value, 1000 + SESSION_SECONDS), false);
  assert.equal(verifySession(sessionKey('s2', 'h1'), value, 2000), false);
  assert.equal(verifySession(sessionKey('s1', 'h2'), value, 2000), false);
  const [issued, expires, sig] = value.split('.');
  assert.equal(verifySession(key, `${issued}.${Number(expires) + 1}.${sig}`, 2000), false);
  assert.equal(verifySession(key, signSession(key, 1000, SESSION_SECONDS * 2), 2000), false);
  for (const junk of [null, '', 'a.b', 'a.b.c', 'x'.repeat(500)]) assert.equal(verifySession(key, junk, 2000), false);
});

test('next only ever leads to a page on this site', () => {
  for (const ok of ['/', '/style.css', '/a?b=1&c=2']) assert.equal(safeNext(ok), ok);
  for (const bad of [null, '', '//evil.com', '/\\evil.com', 'https://evil.com', '/a\r\nX: 1', '/login', '/logout', '/login?next=/x', '/login#x', `/${'a'.repeat(3000)}`]) {
    assert.equal(safeNext(bad), '/', String(bad));
  }
});

test('stays closed until a password is set', async (t) => {
  const { send, login } = await app(t, false);
  assert.equal((await send('GET', '/')).status, 303);
  assert.equal((await send('GET', '/api/repos')).status, 401);
  const page = await send('GET', '/login');
  assert.equal(page.status, 503);
  assert.match(page.body, /scan_common\.auth set-password/);
  assert.equal((await login(PASSWORD)).status, 503);
  const forged = signSession(sessionKey('', ''), 1_800_000_000);
  assert.equal((await send('GET', '/api/repos', { cookie: `revu_session=${forged}` })).status, 401);
});

test('without a session pages redirect to sign-in and API calls get 401', async (t) => {
  const { send } = await app(t);
  const page = await send('GET', '/app.js?x=1');
  assert.equal(page.status, 303);
  assert.equal(page.headers.location, '/login?next=%2Fapp.js%3Fx%3D1');
  assert.equal((await send('GET', '/api/events?token=anything')).status, 401);
  assert.equal((await send('POST', '/api/comment', { 'x-revu-token': 'anything' })).status, 401);
  assert.equal((await send('GET', '/auth/login.css')).headers['content-type'], 'text/css');
  const form = await send('GET', '/login?next=/%22%3E%3Cb%3E');
  assert.equal(form.status, 200);
  assert.doesNotMatch(form.body, /"><b>/);
});

test('signs in, out, and expires', async (t) => {
  const { clock, send, login, logs } = await app(t);
  const res = await login(PASSWORD, '/x?y=1');
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, '/x?y=1');
  assert.match(res.headers['set-cookie']![0], /^revu_session=.*HttpOnly; SameSite=Lax$/);
  assert.match((await login(PASSWORD, '/', { 'x-forwarded-proto': 'https' })).headers['set-cookie']![0], /; Secure$/);
  const cookie = `other=1; ${res.headers['set-cookie']![0].split(';')[0]}`;
  assert.equal((await send('GET', '/api/repos', { cookie })).body, 'diff');
  assert.equal((await send('GET', '/login', { cookie })).headers.location, '/');
  assert.match((await send('GET', '/logout', { cookie })).headers['set-cookie']![0], /Max-Age=0/);
  clock.now += SESSION_SECONDS;
  assert.equal((await send('GET', '/api/repos', { cookie })).status, 401);
  assert.ok(!logs.join().includes(PASSWORD));
});

test('changing the password or the secret signs everyone out', async (t) => {
  const { home, send, cookie } = await app(t);
  for (const [name, value] of [['secret', 's2'], ['password', hash('another password')]] as const) {
    const signedIn = { cookie: await cookie() };
    assert.equal((await send('GET', '/', signedIn)).status, 200);
    setFile(home, name, value);
    assert.equal((await send('GET', '/', signedIn)).status, 303);
  }
});

test('limits failed sign-ins per client, even in parallel', async (t) => {
  const { clock, login } = await app(t);
  const attacker = { 'x-forwarded-for': '6.6.6.6, 10.0.0.5' }; // Apache appends the real peer last
  const tries = await Promise.all(Array.from({ length: MAX_FAILURES + 3 }, () => login('wrong password', '/', attacker)));
  assert.equal(tries.filter((r) => r.status === 401).length, MAX_FAILURES);
  const blocked = await login(PASSWORD, '/', attacker);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers['retry-after']) > 0);
  assert.equal((await login(PASSWORD, '/', { 'x-forwarded-for': '10.0.0.5, 10.0.0.9' })).status, 303);
  clock.now += FAILURE_WINDOW;
  assert.equal((await login(PASSWORD, '/', attacker)).status, 303);
});

test('writes and sign-ins must come from the same origin', async (t) => {
  const { send, login, cookie } = await app(t);
  const signedIn = await cookie();
  const proxied = { cookie: signedIn, 'x-forwarded-host': 'revu.example.local' };
  assert.equal((await send('POST', '/api/comment', { ...proxied, origin: 'http://revu.example.local' })).status, 200);
  assert.equal((await send('POST', '/api/comment', { ...proxied, origin: 'http://health.example.local' })).status, 403);
  assert.equal((await send('POST', '/api/comment', { cookie: signedIn, origin: 'null' })).status, 403);
  assert.equal((await login(PASSWORD, '/', { origin: 'http://evil.example' })).status, 403);
});
