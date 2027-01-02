// "Meu Lume" on the relay: a fake streamer app and fake viewer pages against the real relay.
// Tokens are signed here with a test Ed25519 key, so nothing reaches the accounts API.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import WebSocket from 'ws';

import { createLume } from '../src/lume/http.js';
import { LIMITS, UNLOCK_SCOPE } from '../src/lume/hub.js';
import { base32lower, channelKey, slugOf } from '../src/lume/ids.js';
import { createRelay } from '../src/server.js';
import { Store } from '../src/store.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./lume-fixtures/${name}`, import.meta.url), 'utf8'));
const CHANNEL = fixture('channel.json');
const ANA = fixture('hero-ana.json');
const BIA = fixture('hero-bia.json');
const VECTORS = fixture('vectors.json');

const ORIGIN = 'https://ezstreams.pro';
const SUB_A = '3f1c2a9e-5b7d-4c11-9a0e-2d6b8f4e1a77';
const SUB_B = 'user_1';
const CH_A = channelKey(SUB_A);
const CH_B = channelKey(SUB_B);
const ANA_ACC = { platform: 'twitch', user_id: '40213377' };

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const KID = 'acc-test-1';
const KEYS = [{ kid: KID, x: publicKey.export({ format: 'jwk' }).x }];

let offset = 0;
const now = () => Date.now() + offset;

function token({ sub = SUB_A, expIn = 900, aud = ['ezs-api', 'ezs-gateway', 'ezs-relay'], env = 'prod', typ = 'at+jwt', kid = KID, key = privateKey } = {}) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const iat = Math.floor(now() / 1000);
  const head = enc({ alg: 'EdDSA', typ, kid });
  const body = enc({ iss: 'ezs-accounts', aud, sub, did: '00000000-0000-4000-8000-000000000001', env, iat, exp: iat + expIn });
  return `${head}.${body}.${sign(null, Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
}

let dir;
let relay;
let lume;
let base;
let wsBase;
const open = [];
const logs = [];

async function start({ actionTimeoutMs = 8000, limits = {}, maxPageCount = null } = {}) {
  offset = 0;
  dir = mkdtempSync(join(tmpdir(), 'lume-'));
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  base = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}`;
  logs.length = 0;
  const log = { error: (line) => logs.push(line), log: (line) => logs.push(line) };
  lume = createLume({ publicUrl: base, dataDir: dir, keys: KEYS, now, actionTimeoutMs, dev: true, log, limits, maxPageCount });
  relay = createRelay({ publicUrl: base, store: new Store(dir, 'ab'.repeat(32)), kick: null, rooms: null, lume });
  await new Promise((resolve) => relay.server.listen(port, '127.0.0.1', resolve));
}

afterEach(async () => {
  for (const socket of open.splice(0)) socket.terminate();
  await relay?.close();
  relay = null;
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function until(what, done, ms = 3000) {
  const started = Date.now();
  while (!done()) {
    assert.ok(Date.now() - started < ms, `timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A connected fake app: `send`, `got` (frames), `next(kind)`. */
async function app(tok = token()) {
  const socket = new WebSocket(`${wsBase}/lume/v1/app`, { headers: { Authorization: `Bearer ${tok}` } });
  open.push(socket);
  const got = [];
  const closed = { code: null };
  socket.on('message', (data) => got.push(JSON.parse(data.toString())));
  socket.on('close', (code) => (closed.code = code));
  await new Promise((resolve, reject) => {
    socket.on('open', resolve);
    socket.on('unexpected-response', (_, res) => reject(Object.assign(new Error('refused'), { status: res.statusCode })));
    socket.on('error', reject);
  });
  const next = async (kind, after = 0) => {
    await until(`app gets ${kind}`, () => got.slice(after).some((f) => f.kind === kind));
    return got.slice(after).filter((f) => f.kind === kind).at(-1);
  };
  await next('hello');
  return { socket, got, closed, next, send: (frame) => socket.send(JSON.stringify(frame)) };
}

/** A viewer page socket. */
async function page(account = ANA_ACC, { cookie = null, origin = ORIGIN, ip = '10.0.0.9' } = {}) {
  const headers = { Origin: origin, 'Fly-Client-IP': ip };
  if (cookie) headers.Cookie = cookie;
  const socket = new WebSocket(
    `${wsBase}/lume/v1/socket?platform=${account.platform}&user_id=${encodeURIComponent(account.user_id)}`,
    { headers },
  );
  open.push(socket);
  const got = [];
  socket.on('message', (data) => got.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => {
    socket.on('open', resolve);
    socket.on('unexpected-response', (_, res) => reject(Object.assign(new Error('refused'), { status: res.statusCode })));
    socket.on('error', reject);
  });
  await until('page gets viewer', () => got.some((f) => f.kind === 'viewer'));
  return { socket, got, has: (kind) => got.filter((f) => f.kind === kind) };
}

async function api(method, path, { body, cookie, origin = ORIGIN, xlume = true, ip = '10.0.0.1' } = {}) {
  const headers = { 'Fly-Client-IP': ip };
  if (origin) headers.Origin = origin;
  if (xlume) headers['X-Lume'] = '1';
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, cookies: res.headers.getSetCookie(), headers: res.headers };
}

const cookieValue = (cookies, name) => {
  const found = cookies.find((c) => c.startsWith(`${name}=`));
  return found ? found.split(';')[0] : null;
};

/** Page starts an unlock, the app claims it as `account`, the page polls: returns the cookie. */
async function unlock(theApp, account = ANA_ACC, { cookie = null, ip = '10.0.0.2' } = {}) {
  const started = await api('POST', '/lume/v1/unlock', { cookie, ip });
  assert.equal(started.status, 200);
  assert.match(started.body.code, /^\d{6}$/);
  const pending = cookieValue(started.cookies, 'ezs_lume_unlock');
  const req = `r${Math.random()}`;
  const after = theApp.got.length;
  theApp.send({ kind: 'claim', req, code: started.body.code, ...account, name: 'ana_rpg' });
  const result = await theApp.next('claim_result', after);
  assert.deepEqual(result, { kind: 'claim_result', req, ok: true });
  offset += 2000;
  const done = await api('GET', '/lume/v1/unlock', { cookie: [pending, cookie].filter(Boolean).join('; '), ip });
  assert.equal(done.body.state, 'done');
  return { cookie: cookieValue(done.cookies, 'ezs_lume') ?? cookie, me: done.body.me, poll: done };
}

async function heroIn(theApp, hero = ANA, status = CHANNEL) {
  theApp.send(status);
  theApp.send({ kind: 'hero', hero });
  // A round trip proves the relay handled both frames.
  const after = theApp.got.length;
  theApp.send({ kind: 'sessions_query', req: 'sync', accounts: [ANA_ACC] });
  await theApp.next('sessions', after);
}

const act = (cookie, action, { channel = CH_A, hero = ANA.hero_id, ip } = {}) =>
  api('POST', '/lume/v1/action', { cookie, ip, body: { channel, hero_id: hero, rev: 1, action } });

const EQUIP = { type: 'equip', bag: 1, fp: '0011223344556677' };

// ---------------------------------------------------------------------------------------------

test('ids match the shared vectors and RFC 4648', () => {
  for (const v of VECTORS.base32lower) assert.equal(base32lower(Buffer.from(v.bytes_hex, 'hex')), v.out);
  for (const v of VECTORS.slug) assert.equal(slugOf(v.platform, v.user_id), v.slug);
  for (const v of VECTORS.channel) assert.equal(channelKey(v.sub), v.channel);
  assert.equal(slugOf('twitch', '40213377'), 'ixdubqjc');
  assert.equal(UNLOCK_SCOPE, 'channel');
});

test('the app signs in with an access token for ezs-relay, and only that', async () => {
  await start();
  const refused = async (tok) => {
    await assert.rejects(app(tok), (e) => e.status === 401);
  };
  await refused('nope');
  await refused(token({ aud: ['ezs-api'] }));
  await refused(token({ env: 'dev' }));
  await refused(token({ typ: 'JWT' }));
  await refused(token({ kid: 'unknown' }));
  await refused(token({ expIn: -120 }));
  await refused(token({ key: generateKeyPairSync('ed25519').privateKey }));
  const a = await app();
  const hello = a.got[0];
  assert.equal(hello.kind, 'hello');
  assert.equal(hello.proto, 1);
  assert.equal(hello.channel, CH_A);
  assert.equal(hello.stored_heroes, 0);
  assert.ok(Math.abs(hello.server_ms - now()) < 5000);
  // Refresh: same account works, another account is refused.
  a.send({ kind: 'auth', token: token() });
  const ok = await a.next('auth_ok');
  assert.ok(ok.exp_ms > now());
  const after = a.got.length;
  a.send({ kind: 'auth', token: token({ sub: SUB_B }) });
  assert.equal((await a.next('error', after)).about, 'auth');
});

test('a newer app of the same channel replaces the older (4409); an expired token closes 4401', async () => {
  await start();
  const first = await app();
  const second = await app();
  await until('first closed', () => first.closed.code === 4409);
  assert.equal(second.socket.readyState, WebSocket.OPEN);
  offset += 17 * 60 * 1000;
  lume.hub.tick();
  await until('second closed', () => second.closed.code === 4401);
});

test('snapshots are stored, pushed to open pages, and shown offline after the app leaves', async () => {
  await start();
  const visitor = await page();
  assert.deepEqual(visitor.has('viewer')[0].channels, []);
  assert.equal(visitor.has('hello')[0].me, null);
  const a = await app();
  a.send(CHANNEL);
  a.send({ kind: 'hero', hero: ANA });
  await until('hero pushed', () => visitor.has('hero').length === 1);
  const pushed = visitor.has('hero')[0];
  assert.equal(pushed.channel, CH_A);
  assert.deepEqual(pushed.hero, ANA);
  // The app is told the page is watching that hero.
  await until('watch', () => a.got.some((f) => f.kind === 'watch' && f.hero_ids.includes(ANA.hero_id)));

  const view = await api('GET', `/lume/v1/viewer/twitch/40213377`);
  assert.equal(view.status, 200);
  assert.equal(view.headers.get('cache-control'), 'no-store');
  assert.equal(view.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(view.body.slug, slugOf('twitch', '40213377'));
  assert.equal(view.body.name, 'ana_rpg');
  assert.equal(view.body.private, false);
  assert.equal(view.body.me, null);
  const [ch] = view.body.channels;
  assert.equal(ch.channel, CH_A);
  assert.equal(ch.online, true);
  assert.equal(ch.status.live_open, true);
  assert.equal('english' in ch.status, false);
  assert.equal('kind' in ch.status, false);
  assert.deepEqual(ch.hero, ANA);
  assert.equal(ch.banned, false);

  const short = await api('GET', `/lume/v1/short/${slugOf('twitch', '40213377')}`);
  assert.deepEqual(short.body, ANA_ACC);
  assert.equal((await api('GET', '/lume/v1/short/aaaaaaaa')).status, 404);
  // An unknown account looks just like one with nothing.
  const unknown = await api('GET', '/lume/v1/viewer/kick/999');
  assert.deepEqual(unknown.body.channels, []);
  assert.equal(unknown.body.name, '');

  // An older snapshot arriving late is ignored.
  a.send({ kind: 'hero', hero: { ...ANA, rev: ANA.rev - 1, level: 1 } });
  a.send({ kind: 'hero', hero: { ...ANA, rev: ANA.rev + 1, level: 35 } });
  await until('newer pushed', () => visitor.has('hero').length === 2);
  assert.equal(visitor.has('hero')[1].hero.level, 35);

  a.socket.close();
  await until('offline pushed', () => visitor.has('channel').some((f) => f.online === false));
  const offline = visitor.has('channel').find((f) => f.online === false);
  assert.equal(offline.status.zone, 4);
  const later = await api('GET', `/lume/v1/viewer/twitch/40213377`);
  assert.equal(later.body.channels[0].online, false);
  assert.equal(later.body.channels[0].hero.level, 35);

  const back = await app();
  assert.equal(back.got[0].stored_heroes, 1);
});

test('bad, oversized and flooding frames get an error, not a crash', async () => {
  await start();
  const a = await app();
  a.socket.send('not json');
  assert.equal((await a.next('error')).code, 'bad_frame');
  let after = a.got.length;
  a.send({ kind: 'hero', hero: { ...ANA, accounts: [] } });
  assert.equal((await a.next('error', after)).about, 'hero');
  after = a.got.length;
  a.send({ kind: 'channel', proto: 1, pad: 'x'.repeat(LIMITS.maxFrameBytes) });
  assert.equal((await a.next('error', after)).code, 'too_big');
  after = a.got.length;
  a.send({ kind: 'something_new' });
  for (let i = 0; i < 80; i += 1) a.send(CHANNEL);
  const limited = await a.next('error', after);
  assert.equal(limited.code, 'rate_limited');
  assert.equal(limited.about, 'channel');
});

test('unlock: code on the page, !painel in chat, cookie on the next poll', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  // CSRF: a write needs an allowed origin and X-Lume.
  assert.equal((await api('POST', '/lume/v1/unlock', { xlume: false })).body.code, 'bad_request');
  assert.equal((await api('POST', '/lume/v1/unlock', { origin: 'https://evil.example' })).status, 400);

  const started = await api('POST', '/lume/v1/unlock', { ip: '10.0.0.3' });
  assert.equal(started.body.expires_in_ms, 300000);
  const pendingCookie = started.cookies.find((c) => c.startsWith('ezs_lume_unlock='));
  assert.match(pendingCookie, /Path=\/lume\/v1; Max-Age=300; HttpOnly; SameSite=Lax/);
  const pending = pendingCookie.split(';')[0];
  assert.equal((await api('GET', '/lume/v1/unlock', { cookie: pending })).body.state, 'waiting');
  // Polled too soon.
  assert.equal((await api('GET', '/lume/v1/unlock', { cookie: pending })).status, 429);

  a.send({ kind: 'claim', req: 'bad', code: '000000' === started.body.code ? '000001' : '000000', ...ANA_ACC, name: 'x' });
  assert.equal((await a.next('claim_result')).code, 'bad_code');
  let after = a.got.length;
  a.send({ kind: 'claim', req: 'r1', code: started.body.code, ...ANA_ACC, name: 'ana_rpg' });
  assert.deepEqual(await a.next('claim_result', after), { kind: 'claim_result', req: 'r1', ok: true });
  // One use only.
  after = a.got.length;
  a.send({ kind: 'claim', req: 'r2', code: started.body.code, ...ANA_ACC, name: 'ana_rpg' });
  assert.equal((await a.next('claim_result', after)).code, 'bad_code');

  offset += 2000;
  const done = await api('GET', '/lume/v1/unlock', { cookie: pending });
  assert.equal(done.body.state, 'done');
  const session = done.cookies.find((c) => c.startsWith('ezs_lume='));
  assert.match(session, /^ezs_lume=[A-Za-z0-9_-]{43}; Path=\/lume\/v1; Max-Age=7776000; HttpOnly; SameSite=Lax$/);
  assert.ok(done.cookies.some((c) => c.startsWith('ezs_lume_unlock=;') && c.includes('Max-Age=0')));
  const me = done.body.me;
  assert.equal(me.platform, 'twitch');
  assert.equal(me.user_id, '40213377');
  assert.equal(me.name, 'ana_rpg');
  assert.match(me.sid, /^[0-9a-f]{12}$/);
  assert.equal(me.forge_from_ms, me.created_ms + 10 * 60 * 1000);
  assert.deepEqual(me.channels, [CH_A]);
  // Only the hash is stored.
  const raw = session.split(';')[0].slice('ezs_lume='.length);
  assert.equal(JSON.stringify(lume.db.sessionsOf('twitch', '40213377')).includes(raw), false);
  // An expired code reads "expired".
  const late = await api('POST', '/lume/v1/unlock', { ip: '10.0.0.4' });
  offset += 6 * 60 * 1000;
  const lateCookie = cookieValue(late.cookies, 'ezs_lume_unlock');
  assert.equal((await api('GET', '/lume/v1/unlock', { cookie: lateCookie })).body.state, 'expired');

  const view = await api('GET', '/lume/v1/viewer/twitch/40213377', { cookie: session.split(';')[0] });
  assert.equal(view.body.me.sid, me.sid);
});

test('unlock start and claims are rate limited', async () => {
  await start();
  for (let i = 0; i < 5; i += 1) assert.equal((await api('POST', '/lume/v1/unlock', { ip: '10.9.9.9' })).status, 200);
  const sixth = await api('POST', '/lume/v1/unlock', { ip: '10.9.9.9' });
  assert.equal(sixth.status, 429);
  assert.equal(sixth.body.code, 'rate_limited');
  assert.ok(sixth.body.retry_after_ms > 0);
  const a = await app();
  await heroIn(a);
  const claim = async (req, code, account = ANA_ACC) => {
    const after = a.got.length;
    a.send({ kind: 'claim', req, code, ...account, name: 'x' });
    return (await a.next('claim_result', after)).code;
  };
  // M5: 3 wrong codes per viewer per minute, then that viewer (only) is held.
  for (let i = 0; i < 3; i += 1) assert.equal(await claim(`b${i}`, `00000${i}`), 'bad_code');
  assert.equal(await claim('b4', '000009'), 'rate_limited');
});

test('at most 3 sessions per account: the least recently used is revoked and its page told', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  const first = await unlock(a, ANA_ACC, { ip: '10.0.1.1' });
  const firstPage = await page(ANA_ACC, { cookie: first.cookie });
  assert.equal(firstPage.has('hello')[0].me.sid, first.me.sid);
  offset += 120_000;
  await unlock(a, ANA_ACC, { ip: '10.0.1.2' });
  offset += 120_000;
  await unlock(a, ANA_ACC, { ip: '10.0.1.3' });
  offset += 120_000;
  const fourth = await unlock(a, ANA_ACC, { ip: '10.0.1.4' });
  await until('revoked pushed', () => firstPage.has('session').length === 1);
  assert.deepEqual(firstPage.has('session')[0], { kind: 'session', state: 'revoked' });
  const list = await api('GET', '/lume/v1/sessions', { cookie: fourth.cookie });
  assert.equal(list.body.sessions.length, 3);
  assert.equal(list.body.sessions.filter((s) => s.current).length, 1);
  assert.ok(list.body.sessions.every((s) => s.ua && !('hash' in s)));
  assert.equal((await act(first.cookie, EQUIP)).body.code, 'session_revoked');
});

test('revoke from chat (!painel sair) ends every session of those accounts and tells open pages', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  const s = await unlock(a);
  const p = await page(ANA_ACC, { cookie: s.cookie });
  let after = a.got.length;
  a.send({ kind: 'sessions_query', req: 'q', accounts: [ANA_ACC] });
  const sessions = await a.next('sessions', after);
  assert.equal(sessions.sessions.length, 1);
  assert.equal(sessions.sessions[0].sid, s.me.sid);
  assert.equal(sessions.sessions[0].here, true);
  assert.equal(JSON.stringify(sessions).includes(s.cookie.split('=')[1]), false);
  after = a.got.length;
  a.send({ kind: 'revoke', req: 'x', accounts: [ANA_ACC, { platform: 'kick', user_id: '1' }] });
  assert.deepEqual(await a.next('revoke_result', after), { kind: 'revoke_result', req: 'x', revoked: 1 });
  await until('page told', () => p.has('session').length === 1);
  const refused = await act(s.cookie, EQUIP);
  assert.equal(refused.status, 401);
  assert.equal(refused.body.code, 'session_revoked');
  assert.equal(refused.body.text_pt, 'Este navegador foi desligado. Desbloqueie de novo para mexer.');
});

test('actions: forwarded to the app with who asked, and the answer comes back as the body', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  const s = await unlock(a);
  const pending = act(s.cookie, { type: 'up', buy: [{ attr: 'for', qty: 3 }, { attr: 'agi', qty: 2 }] });
  const forwarded = await a.next('action');
  assert.match(forwarded.id, /^[0-9a-f]{12}$/);
  assert.equal(forwarded.hero_id, ANA.hero_id);
  assert.deepEqual(forwarded.as, ANA_ACC);
  assert.deepEqual(forwarded.session, { sid: s.me.sid, created_ms: s.me.created_ms, claimed_here: true });
  assert.equal(forwarded.rev, 1);
  assert.deepEqual(forwarded.action, { type: 'up', buy: [{ attr: 'for', qty: 3 }, { attr: 'agi', qty: 2 }] });
  a.send({ kind: 'action_result', id: forwarded.id, ok: true, text_pt: '+3 FOR', text_en: '+3 STR', rev: 2, quote: null });
  const answer = await pending;
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, { ok: true, text_pt: '+3 FOR', text_en: '+3 STR', rev: 2, quote: null });

  // A game refusal keeps the app's code and texts.
  offset += 2000;
  const second = act(s.cookie, EQUIP);
  const f2 = await a.next('action', a.got.indexOf(forwarded) + 1);
  a.send({ kind: 'action_result', id: f2.id, ok: false, code: 'not_in_battle', text_pt: 'x', text_en: 'y', rev: 2 });
  const refused = await second;
  assert.equal(refused.status, 200);
  assert.equal(refused.body.code, 'not_in_battle');
});

test('every relay refusal, in order, with pt-BR and en texts', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  a.send({ kind: 'hero', hero: BIA });
  const s = await unlock(a);
  const ip = () => `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
  const check = async (res, status, code) => {
    assert.equal(res.status, status, `${code}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.code, code);
    assert.ok(res.body.text_pt && res.body.text_en, code);
    offset += 1100;
  };
  const send = (cookie, action, extra) => act(cookie, action, { ip: ip(), ...extra });

  await check(await api('POST', '/lume/v1/action', { cookie: s.cookie, body: { channel: CH_A } }), 400, 'bad_request');
  await check(await send(s.cookie, { type: 'up', buy: [{ attr: 'for', qty: 1 }, { attr: 'for', qty: 1 }] }), 400, 'bad_request');
  await check(await send(s.cookie, { type: 'equip', bag: 1, fp: 'XYZ' }), 400, 'bad_request');
  await check(await send(s.cookie, { type: 'jogar' }), 400, 'bad_request');
  await check(await api('POST', '/lume/v1/action', { cookie: s.cookie, xlume: false, body: {} }), 400, 'bad_request');
  await check(await send(null, EQUIP), 401, 'not_signed_in');
  await check(await send('ezs_lume=forged', EQUIP), 401, 'session_revoked');
  await check(await send(s.cookie, EQUIP, { hero: BIA.hero_id }), 403, 'not_owner');
  await check(await send(s.cookie, EQUIP, { hero: 'no-such-hero' }), 403, 'not_owner');

  // Per-channel unlock: the same hero in channel B needs an unlock typed in channel B.
  const b = await app(token({ sub: SUB_B }));
  await heroIn(b);
  const other = await send(s.cookie, EQUIP, { channel: CH_B });
  await check(other, 403, 'not_unlocked_here');
  assert.match(other.body.text_pt, /!painel/);
  assert.match(other.body.text_en, /!panel/);

  const status = async (changes) => {
    a.send({ ...CHANNEL, ...changes });
    const after = a.got.length;
    a.send({ kind: 'sessions_query', req: 'sync', accounts: [ANA_ACC] });
    await a.next('sessions', after);
  };
  await status({ proto: 0 });
  await check(await send(s.cookie, EQUIP), 200, 'old_app');
  await status({ panel_on: false });
  await check(await send(s.cookie, EQUIP), 200, 'panel_off');
  await status({ game_on: false });
  await check(await send(s.cookie, EQUIP), 200, 'game_off');
  await status({ running: false });
  await check(await send(s.cookie, EQUIP), 200, 'game_off');
  await status({ live_open: false });
  const closed = await send(s.cookie, EQUIP);
  await check(closed, 200, 'live_closed');
  assert.equal(closed.body.text_pt, 'A live não está aberta no momento.');
  assert.equal(closed.body.text_en, "The live isn't open right now.");
  // Live closed refuses every action type, the page stays viewable.
  for (const action of [
    { type: 'up', buy: [{ attr: 'agi', qty: 1 }] },
    { type: 'class', class: 'samurai' },
    { type: 'forge_quote', ask: { mode: 'recycle', bag: 1, fp: '0011223344556677' } },
    { type: 'forge_confirm', quote_id: 'q_1', typed: 'DESFAZER' },
  ]) {
    await check(await send(s.cookie, action), 200, 'live_closed');
  }
  const view = await api('GET', '/lume/v1/viewer/twitch/40213377', { cookie: s.cookie });
  assert.equal(view.body.channels.find((c) => c.channel === CH_A).status.live_open, false);
  assert.deepEqual(view.body.channels.find((c) => c.channel === CH_A).hero, ANA);
  await status({});

  // New browser: forge confirmations wait 10 minutes.
  const young = await send(s.cookie, { type: 'forge_confirm', quote_id: 'q_7f3a9c21', typed: 'DESFAZER' });
  await check(young, 403, 'too_new');
  assert.ok(young.body.retry_after_ms > 8 * 60 * 1000 && young.body.retry_after_ms <= 10 * 60 * 1000);
  assert.match(young.body.text_pt, /liberam em \d+ min/);

  // Banned: tombstone; the owner sees "banned", visitors don't see the channel.
  b.send({ kind: 'hero_gone', hero_id: ANA.hero_id, reason: 'banned' });
  await until('tombstone', () => lume.db.hero(CH_B, ANA.hero_id)?.banned);
  await check(await send(s.cookie, EQUIP, { channel: CH_B }), 403, 'banned');

  a.socket.close();
  await until('app gone', () => lume.hub.stats().apps === 1);
  await check(await send(s.cookie, EQUIP), 200, 'channel_offline');
  // No log line holds a name, an id or a code.
  for (const line of logs) assert.doesNotMatch(line, /40213377|ana_rpg/);
});

test('forge confirmations go through after 10 minutes; bursts are rate limited', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  const s = await unlock(a);
  offset += 10 * 60 * 1000 + 1;
  const confirm = act(s.cookie, { type: 'forge_confirm', quote_id: 'q_7f3a9c21', typed: 'DESFAZER' });
  const f = await a.next('action');
  assert.equal(f.action.type, 'forge_confirm');
  assert.equal(f.action.typed, 'DESFAZER');
  // Same second: refused without reaching the app.
  const quick = await act(s.cookie, EQUIP);
  assert.equal(quick.status, 429);
  assert.equal(quick.body.code, 'rate_limited');
  assert.ok(quick.body.retry_after_ms > 0 && quick.body.retry_after_ms <= 1000);
  assert.equal(a.got.filter((x) => x.kind === 'action').length, 1);
  a.send({ kind: 'action_result', id: f.id, ok: true, text_pt: 'ok', text_en: 'ok', rev: 3, quote: null });
  assert.equal((await confirm).status, 200);
  // 20 per minute per hero.
  for (let i = 0; i < 19; i += 1) {
    offset += 1001;
    const p = act(s.cookie, EQUIP);
    const before = a.got.filter((x) => x.kind === 'action').length;
    await until('forwarded', () => a.got.filter((x) => x.kind === 'action').length > before);
    const fwd = a.got.filter((x) => x.kind === 'action').at(-1);
    a.send({ kind: 'action_result', id: fwd.id, ok: true, text_pt: '', text_en: '', rev: 4, quote: null });
    await p;
  }
  offset += 1001;
  const over = await act(s.cookie, EQUIP);
  assert.equal(over.body.code, 'rate_limited');
});

test('no answer in time: the page hears no_answer and a late result is dropped', async () => {
  await start({ actionTimeoutMs: 150 });
  const a = await app();
  await heroIn(a);
  const s = await unlock(a);
  const res = act(s.cookie, EQUIP);
  const f = await a.next('action');
  const answer = await res;
  assert.equal(answer.body.code, 'no_answer');
  assert.equal(answer.body.text_pt, 'Sem resposta do jogo. Confira em instantes antes de tentar de novo.');
  a.send({ kind: 'action_result', id: f.id, ok: true, text_pt: '', text_en: '', rev: 1, quote: null });
  // The app going away mid-action answers at once.
  offset += 2000;
  const second = act(s.cookie, EQUIP);
  await until('second forwarded', () => a.got.filter((x) => x.kind === 'action').length === 2);
  a.socket.terminate();
  assert.equal((await second).body.code, 'no_answer');
  assert.equal(lume.hub.stats().waiting, 0);
});

test('per-channel unlock: unlocking again in channel B adds it to the same browser session', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  const b = await app(token({ sub: SUB_B }));
  await heroIn(b);
  const s = await unlock(a);
  assert.deepEqual(s.me.channels, [CH_A]);
  offset += 2000;
  const again = await unlock(b, ANA_ACC, { cookie: s.cookie, ip: '10.0.7.7' });
  // Same browser, same account: no new cookie, one more channel.
  assert.equal(again.poll.cookies.some((c) => c.startsWith('ezs_lume=')), false);
  assert.deepEqual(new Set(again.me.channels), new Set([CH_A, CH_B]));
  assert.equal(again.me.sid, s.me.sid);
  const res = act(s.cookie, EQUIP, { channel: CH_B });
  const f = await b.next('action');
  assert.equal(f.session.claimed_here, true);
  b.send({ kind: 'action_result', id: f.id, ok: true, text_pt: '', text_en: '', rev: 1, quote: null });
  assert.equal((await res).status, 200);
  assert.equal((await api('GET', '/lume/v1/sessions', { cookie: s.cookie })).body.sessions.length, 1);

  // A different account in the same browser replaces the old session.
  a.send({ kind: 'hero', hero: BIA });
  offset += 2000;
  const bia = await unlock(a, { platform: 'kick', user_id: '123456' }, { cookie: s.cookie, ip: '10.0.7.8' });
  assert.notEqual(bia.cookie, s.cookie);
  assert.equal((await act(s.cookie, EQUIP)).body.code, 'session_revoked');
});

test('privacy: visitors see nothing of a private account; owners see everything', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  a.send({ kind: 'hero', hero: BIA });
  const s = await unlock(a);
  const visitorPage = await page(ANA_ACC, { ip: '10.0.2.1' });
  const set = await api('PUT', '/lume/v1/privacy', { cookie: s.cookie, body: { private: true } });
  assert.deepEqual(set.body, { ok: true, private: true });
  await until('viewer re-sent', () => visitorPage.has('viewer').length === 2);
  assert.deepEqual(visitorPage.has('viewer')[1].channels, []);
  assert.equal(visitorPage.has('viewer')[1].private, true);
  assert.deepEqual((await api('GET', '/lume/v1/viewer/twitch/40213377')).body.channels, []);
  const own = await api('GET', '/lume/v1/viewer/twitch/40213377', { cookie: s.cookie });
  assert.equal(own.body.channels.length, 1);
  // Pushes skip visitors of a private page.
  a.send({ kind: 'hero', hero: { ...ANA, rev: ANA.rev + 5 } });
  const ownerPage = await page(ANA_ACC, { cookie: s.cookie, ip: '10.0.2.2' });
  a.send({ kind: 'hero', hero: { ...ANA, rev: ANA.rev + 6 } });
  await until('owner pushed', () => ownerPage.has('hero').length === 1);
  assert.equal(visitorPage.has('hero').length, 0);

  // A hero is hidden when any of its accounts is private.
  assert.equal((await api('GET', '/lume/v1/viewer/kick/123456')).body.channels.length, 1);
  offset += 2000;
  const yt = await unlock(a, { platform: 'youtube', user_id: 'UCabcdefghijklmnopqrstuv' }, { ip: '10.0.2.3' });
  await api('PUT', '/lume/v1/privacy', { cookie: yt.cookie, body: { private: true } });
  assert.deepEqual((await api('GET', '/lume/v1/viewer/kick/123456')).body.channels, []);
  // The linked account owns that hero, so it still sees it on the kick page.
  assert.equal((await api('GET', '/lume/v1/viewer/kick/123456', { cookie: yt.cookie })).body.channels.length, 1);
  assert.equal((await api('PUT', '/lume/v1/privacy', { cookie: s.cookie, body: { private: 'yes' } })).status, 400);
});

test('bans, deletions and new seasons leave the pages', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  a.send({ kind: 'hero', hero: BIA });
  const s = await unlock(a);
  const visitor = await page(ANA_ACC, { ip: '10.0.3.1' });
  a.send({ kind: 'hero_gone', hero_id: ANA.hero_id, reason: 'banned' });
  await until('gone pushed', () => visitor.has('hero_gone').length === 1);
  assert.deepEqual(visitor.has('hero_gone')[0], { kind: 'hero_gone', channel: CH_A, hero_id: ANA.hero_id });
  assert.deepEqual((await api('GET', '/lume/v1/viewer/twitch/40213377')).body.channels, []);
  const own = (await api('GET', '/lume/v1/viewer/twitch/40213377', { cookie: s.cookie })).body.channels;
  assert.equal(own.length, 1);
  assert.equal(own[0].banned, true);
  assert.equal(own[0].hero, null);
  // Unban: a fresh hero clears the tombstone.
  a.send({ kind: 'hero', hero: { ...ANA, rev: ANA.rev + 10 } });
  await until('unbanned', () => lume.db.hero(CH_A, ANA.hero_id)?.banned === false);
  assert.equal((await api('GET', '/lume/v1/viewer/twitch/40213377')).body.channels.length, 1);

  a.send({ kind: 'hero_gone', hero_id: BIA.hero_id, reason: 'deleted' });
  await until('deleted', () => lume.db.hero(CH_A, BIA.hero_id) === null);
  assert.deepEqual(lume.db.accountsOf('kick', '123456'), []);

  a.send({ kind: 'season', season: 2 });
  await until('season', () => lume.db.hero(CH_A, ANA.hero_id) === null);
  assert.equal(visitor.has('hero_gone').length, 2);
});

test('sessions from the page: list, remove one, logout, revoke all', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  const one = await unlock(a, ANA_ACC, { ip: '10.0.4.1' });
  offset += 60_000;
  const two = await unlock(a, ANA_ACC, { ip: '10.0.4.2' });
  offset += 60_000;
  const three = await unlock(a, ANA_ACC, { ip: '10.0.4.3' });
  assert.equal((await api('GET', '/lume/v1/sessions')).body.code, 'not_signed_in');
  const remove = await api('DELETE', `/lume/v1/sessions/${one.me.sid}`, { cookie: three.cookie });
  assert.equal(remove.status, 200);
  assert.equal((await api('DELETE', `/lume/v1/sessions/${one.me.sid}`, { cookie: three.cookie })).status, 404);
  const out = await api('POST', '/lume/v1/logout', { cookie: two.cookie });
  assert.ok(out.cookies.some((c) => c.startsWith('ezs_lume=;') && c.includes('Max-Age=0')));
  assert.equal((await api('GET', '/lume/v1/sessions', { cookie: two.cookie })).body.code, 'session_revoked');
  const page3 = await page(ANA_ACC, { cookie: three.cookie, ip: '10.0.4.4' });
  const all = await api('POST', '/lume/v1/sessions/revoke-all', { cookie: three.cookie });
  assert.deepEqual(all.body, { ok: true, revoked: 1 });
  await until('page told', () => page3.has('session').length === 1);
  assert.deepEqual(lume.db.sessionsOf('twitch', '40213377'), []);
});

test('the cookie slides: sent again after a day of use', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  const s = await unlock(a);
  assert.equal((await api('GET', '/lume/v1/sessions', { cookie: s.cookie })).cookies.length, 0);
  offset += 25 * 60 * 60 * 1000;
  const later = await api('GET', '/lume/v1/sessions', { cookie: s.cookie });
  assert.ok(later.cookies.some((c) => c.startsWith(`${s.cookie};`) && c.includes('Max-Age=7776000')));
});

test('retention: heroes, channels and sessions go after 90 days without use', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  const s = await unlock(a);
  a.socket.close();
  await until('app gone', () => lume.hub.stats().apps === 0);
  offset += 91 * 24 * 60 * 60 * 1000;
  lume.hub.sweep();
  assert.equal(lume.db.hero(CH_A, ANA.hero_id), null);
  assert.equal(lume.db.channel(CH_A), null);
  assert.deepEqual(lume.db.sessionsOf('twitch', '40213377'), []);
  assert.equal((await api('GET', '/lume/v1/sessions', { cookie: s.cookie })).body.code, 'session_revoked');
});

test('CORS: allowlisted origins only; page sockets need one too', async () => {
  await start();
  const pre = await fetch(`${base}/lume/v1/action`, {
    method: 'OPTIONS',
    headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,x-lume' },
  });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(pre.headers.get('access-control-allow-credentials'), 'true');
  assert.match(pre.headers.get('access-control-allow-headers'), /X-Lume/);
  assert.equal(pre.headers.get('access-control-max-age'), '600');
  const bad = await fetch(`${base}/lume/v1/action`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
  assert.equal(bad.status, 403);
  // Dev adds the local site.
  const dev = await api('GET', '/lume/v1/viewer/twitch/1', { origin: 'http://localhost:4321' });
  assert.equal(dev.headers.get('access-control-allow-origin'), 'http://localhost:4321');
  const evil = await api('GET', '/lume/v1/viewer/twitch/1', { origin: 'https://evil.example' });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
  await assert.rejects(page(ANA_ACC, { origin: 'https://evil.example' }), (e) => e.status === 403);
  // 10 page sockets per address.
  for (let i = 0; i < 10; i += 1) await page(ANA_ACC, { ip: '10.0.5.5' });
  await assert.rejects(page(ANA_ACC, { ip: '10.0.5.5' }), (e) => e.status === 429);
  // 60 reads a minute per address.
  let last;
  for (let i = 0; i < 61; i += 1) last = await api('GET', '/lume/v1/viewer/twitch/1', { ip: '10.0.5.6' });
  assert.equal(last.status, 429);
  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.lume, true);
});

test('LUME_DEV_JWKS is refused outside local dev', () => {
  assert.throws(
    () => createLume({ publicUrl: 'https://multistream-relay-ttd.fly.dev', dev: true, devJwks: 'x.json', dbPath: ':memory:' }),
    /LUME_DEV_JWKS/,
  );
  assert.throws(
    () => createLume({ publicUrl: 'http://localhost:8787', dev: false, devJwks: 'x.json', dbPath: ':memory:' }),
    /LUME_DEV_JWKS/,
  );
});

test('the same name on Twitch and Kick is two viewers: lookups key on platform + user id', async () => {
  await start();
  const a = await app();
  // Same display name, and even the same user id text (the lowercase-name fallback), on two platforms.
  const twitchAna = { ...ANA, hero_id: 'tw-ana', accounts: [{ platform: 'twitch', user_id: 'ana_rpg', name: 'ana_rpg' }] };
  const kickAna = { ...ANA, hero_id: 'kk-ana', accounts: [{ platform: 'kick', user_id: 'ana_rpg', name: 'ana_rpg' }] };
  await heroIn(a, twitchAna);
  await heroIn(a, kickAna);
  const tw = { platform: 'twitch', user_id: 'ana_rpg' };
  const kk = { platform: 'kick', user_id: 'ana_rpg' };
  // Pages are separate.
  const twView = await api('GET', '/lume/v1/viewer/twitch/ana_rpg');
  const kkView = await api('GET', '/lume/v1/viewer/kick/ana_rpg');
  assert.deepEqual(twView.body.channels.map((c) => c.hero.hero_id), ['tw-ana']);
  assert.deepEqual(kkView.body.channels.map((c) => c.hero.hero_id), ['kk-ana']);
  assert.notEqual(twView.body.slug, kkView.body.slug);
  // A claim typed on Kick never grants the Twitch hero.
  const s = await unlock(a, kk);
  assert.equal(s.me.platform, 'kick');
  assert.equal((await act(s.cookie, EQUIP, { hero: 'tw-ana' })).body.code, 'not_owner');
  assert.equal((await api('GET', '/lume/v1/viewer/twitch/ana_rpg', { cookie: s.cookie })).body.channels.length, 1);
  assert.deepEqual(lume.db.sessionsOf('twitch', 'ana_rpg'), []);
  // Privacy of the Kick account leaves the Twitch page public.
  await api('PUT', '/lume/v1/privacy', { cookie: s.cookie, body: { private: true } });
  assert.deepEqual((await api('GET', '/lume/v1/viewer/kick/ana_rpg')).body.channels, []);
  assert.equal((await api('GET', '/lume/v1/viewer/twitch/ana_rpg')).body.channels.length, 1);
  // Revoking the Twitch account leaves the Kick session alone.
  offset += 2000;
  const t = await unlock(a, tw, { ip: '10.0.8.8' });
  const after = a.got.length;
  a.send({ kind: 'revoke', req: 'rv', accounts: [tw] });
  assert.equal((await a.next('revoke_result', after)).revoked, 1);
  assert.equal((await api('GET', '/lume/v1/sessions', { cookie: t.cookie })).body.code, 'session_revoked');
  assert.equal((await api('GET', '/lume/v1/sessions', { cookie: s.cookie })).body.sessions.length, 1);
  // Sessions queried per platform account.
  const q = a.got.length;
  a.send({ kind: 'sessions_query', req: 'sq', accounts: [tw] });
  assert.deepEqual((await a.next('sessions', q)).sessions, []);
});

test("the app's real shapes: piece ids + set, forge_ilvl, a compact hero up to ~32 KB, 8 accounts at most", async () => {
  await start();
  const visitor = await page();
  const a = await app();
  a.send(CHANNEL);
  // A compact bag (texts gone, numbers and kinds kept), padded to just under 32 KB of hero JSON.
  const bagItem = (n) => ({
    number: n, fp: n.toString(16).padStart(16, '0'), slot: 'helm', base: 'kabuto_chifre_partido', set: 'juramento_de_kurogane',
    rarity: 'divine', item_level: 80, base_bonus: { hp: 293, armour: 20 },
    affixes: [1, 2, 3, 4].map((index) => ({ index, kind: 'chefe', value: 0.12 })), rerolled: false,
  });
  const big = { ...ANA, compact: 2, forge_ilvl: 80, bag: [] };
  for (let n = 1; JSON.stringify(big).length < 31.5 * 1024; n += 1) big.bag.push(bagItem(n));
  const frame = JSON.stringify({ kind: 'hero', hero: big });
  assert.ok(frame.length > 31 * 1024 && frame.length <= LIMITS.maxFrameBytes, `frame ${frame.length}`);
  a.socket.send(frame);
  await until('compact hero pushed', () => visitor.has('hero').length === 1);
  const stored = (await api('GET', '/lume/v1/viewer/twitch/40213377')).body.channels[0].hero;
  assert.equal(stored.compact, 2);
  assert.equal(stored.forge_ilvl, 80);
  assert.equal(stored.bag[0].base, 'kabuto_chifre_partido');
  assert.equal(stored.bag[0].set, 'juramento_de_kurogane');
  assert.equal(stored.worn[0].affixes[0].text_pt, '+4 AGI');
  // 9 accounts is not a hero the relay takes (the app sends 8 at most).
  const nine = Array.from({ length: 9 }, (_, i) => ({ platform: 'kick', user_id: String(100 + i), name: 'x' }));
  let after = a.got.length;
  a.send({ kind: 'hero', hero: { ...ANA, rev: ANA.rev + 5, accounts: nine } });
  assert.equal((await a.next('error', after)).about, 'hero');
  after = a.got.length;
  a.send({ kind: 'hero', hero: { ...ANA, rev: ANA.rev + 6, accounts: nine.slice(0, 8).concat([{ ...ANA_ACC, name: 'ana_rpg' }]).slice(1) } });
  a.send({ kind: 'sessions_query', req: 'sync', accounts: [ANA_ACC] });
  await a.next('sessions', after);
  assert.equal(a.got.slice(after).some((f) => f.kind === 'error'), false);
});

test('an up that buys nothing comes back ok:false with its rule; a forge piece is asked by piece id', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  const s = await unlock(a);
  const pending = act(s.cookie, { type: 'up', buy: [{ attr: 'sab', qty: 1 }] });
  const f = await a.next('action');
  a.send({ kind: 'action_result', id: f.id, ok: false, code: 'rule', rule: 'at_cap', text_pt: 'SAB no máximo (64)', text_en: 'WIS at max (64)', rev: 1, quote: null });
  const r = await pending;
  assert.equal(r.status, 200);
  assert.equal(r.body.rule, 'at_cap');
  assert.equal(r.body.code, 'rule');
  offset += 2000;
  const quote = act(s.cookie, { type: 'forge_quote', ask: { mode: 'piece', slot: 'helm', base: 'kabuto_chifre_partido', rarity: 'epic' } });
  const q = await a.next('action', a.got.indexOf(f) + 1);
  assert.equal(q.action.ask.base, 'kabuto_chifre_partido');
  a.send({ kind: 'action_result', id: q.id, ok: false, code: 'rule', rule: 'not_enough_essence', text_pt: 'x', text_en: 'y', rev: 1, quote: null });
  assert.equal((await quote).body.rule, 'not_enough_essence');
});

test('0.1.101: enhance and raid exchange asks pass; plus, grade, stones, bonus and raid fields reach the page', async () => {
  await start();
  const visitor = await page();
  const a = await app();
  const status = {
    ...CHANNEL,
    bonus_fury_s: 240, bonus_wall_s: 0, bonus_breath_s: 615,
    raid_vote: null,
    raid_exchange: [
      { id: 'kabuto_dos_sinos', name_pt: 'Kabuto dos Sinos', name_en: 'Bell Kabuto', cost: 150, kind: 'piece' },
      { id: 'fita_do_canal', name_pt: 'Fita do canal', name_en: 'Channel ribbon', cost: 40, kind: 'cosmetic' },
    ],
    raid: { raid: 'templo_dos_sinos', stage: 4, wave: 'ninho', boss_phase: 2, comeback: false, boss_hp: 5200, boss_max_hp: 18000, larvae_alive: 3, entrants: 6, visitors: 2, final_toll: false, junk: '<b>' },
  };
  const item = { ...ANA.worn[0], plus: 3, plus_next_stones: 5, plus_next_essence: 125, grade: 'SS' };
  const maxed = { ...ANA.worn[0], fp: 'ffeeddccbbaa9988', plus: 5, plus_next_stones: null, plus_next_essence: null, grade: null };
  await heroIn(a, { ...ANA, worn: [item, ...ANA.worn.slice(1)], bag: [maxed], stones: 7, raid_lumes: 180, raid_stones: 7, raid_pity: 12, raid_cosmetics: ['fita_do_canal'] }, status);
  await until('hero pushed', () => visitor.has('hero').length >= 1);
  const shown = visitor.has('hero').at(-1).hero;
  assert.deepEqual([shown.worn[0].plus, shown.worn[0].plus_next_stones, shown.worn[0].plus_next_essence, shown.worn[0].grade], [3, 5, 125, 'SS']);
  assert.equal(shown.bag[0].grade, null);
  assert.deepEqual(shown.raid_cosmetics, ['fita_do_canal']);
  assert.deepEqual([shown.bag[0].plus_next_stones, shown.bag[0].plus_next_essence], [null, null]);
  assert.deepEqual([shown.stones, shown.raid_lumes, shown.raid_stones, shown.raid_pity], [7, 180, 7, 12]);
  a.send(status);
  await until('channel pushed', () => visitor.has('channel').some((f) => f.status?.raid));
  const ch = visitor.has('channel').findLast((f) => f.status?.raid).status;
  assert.deepEqual([ch.bonus_fury_s, ch.bonus_wall_s, ch.bonus_breath_s], [240, 0, 615]);
  assert.equal(ch.raid.wave, 'ninho');
  assert.equal(ch.raid.boss_phase, 2);
  assert.equal('junk' in ch.raid, false);
  assert.equal(ch.raid_vote, null);
  assert.deepEqual(ch.raid_exchange.map((o) => [o.id, o.cost, o.kind]), [['kabuto_dos_sinos', 150, 'piece'], ['fita_do_canal', 40, 'cosmetic']]);
  // A grade that isn't S/SS/SSS is dropped, the hero kept (lume-shape.test.js); a plus that isn't a number refuses the hero.
  let after = a.got.length;
  a.send({ kind: 'hero', hero: { ...ANA, worn: [{ ...ANA.worn[0], plus: '<b>5</b>' }] } });
  assert.equal((await a.next('error', after)).about, 'hero');

  const s = await unlock(a);
  const enhance = act(s.cookie, { type: 'forge_quote', ask: { mode: 'enhance', target: { worn: 'weapon', fp: item.fp } } });
  const f = await a.next('action');
  assert.equal(f.action.ask.mode, 'enhance');
  a.send({
    kind: 'action_result', id: f.id, ok: true, text_pt: 'ok', text_en: 'ok', rev: 2,
    quote: { quote_id: 'q_e', mode: 'enhance', essence_cost: 125, stones_cost: 5, stones_gain: 0, result: { ...item, plus: 4 }, balance_after: { essence: 10, cores: [0, 0, 0], stones: 2 } },
  });
  const q = (await enhance).body.quote;
  assert.deepEqual([q.stones_cost, q.result.plus, q.balance_after.stones], [5, 4, 2]);

  offset += 2000;
  const refused = act(s.cookie, { type: 'forge_quote', ask: { mode: 'enhance', target: { bag: 1, fp: maxed.fp } } });
  const g = await a.next('action', a.got.indexOf(f) + 1);
  a.send({ kind: 'action_result', id: g.id, ok: false, code: 'rule', rule: 'max_plus', text_pt: 'x', text_en: 'y', rev: 2, quote: null });
  assert.equal((await refused).body.rule, 'max_plus');

  // The exchange is done at once by the app, so a new browser waits like a forge confirm.
  offset += 2000;
  const young = await act(s.cookie, { type: 'raid_exchange', offer: 'kabuto_dos_sinos' });
  assert.equal(young.body.code, 'too_new');
  offset += 11 * 60 * 1000;
  const swap = act(s.cookie, { type: 'raid_exchange', offer: 'kabuto_dos_sinos' });
  const x = await a.next('action', a.got.indexOf(g) + 1);
  assert.equal(x.action.offer, 'kabuto_dos_sinos');
  a.send({ kind: 'action_result', id: x.id, ok: false, code: 'rule', rule: 'not_enough_lumes', text_pt: 'x', text_en: 'y', rev: 2, quote: null });
  assert.equal((await swap).body.rule, 'not_enough_lumes');

  // Unknown offers and enhance without a target never reach the app.
  offset += 2000;
  after = a.got.length;
  assert.equal((await act(s.cookie, { type: 'raid_exchange', offer: 'espada_lendaria' })).body.code, 'bad_request');
  offset += 2000;
  assert.equal((await act(s.cookie, { type: 'forge_quote', ask: { mode: 'enhance' } })).body.code, 'bad_request');
  assert.equal(a.got.slice(after).some((fr) => fr.kind === 'action'), false);
});

test('0.1.102: class Bell sets reach the page; raid_recast passes, waits when it spends, and is checked', async () => {
  await start();
  const visitor = await page();
  const a = await app();
  const byClass = {
    samurai: { id: 'kabuto_dos_sinos', name_pt: 'Kabuto dos Sinos', name_en: 'Bell Kabuto', icon: 'sam_kabuto.png' },
    ninja: { id: 'capuz_do_sino_calado', name_pt: 'Capuz do Sino Calado', name_en: 'Silenced Bell Hood', icon: 'nin_capuz.png', junk: '<b>' },
  };
  const status = {
    ...CHANNEL,
    raid_vote: null,
    raid: null,
    raid_exchange: [
      { id: 'kabuto_dos_sinos', name_pt: 'Kabuto dos Sinos', name_en: 'Bell Kabuto', cost: 150, kind: 'piece', by_class: byClass },
      { id: 'pedra', name_pt: 'Pedra', name_en: 'Stone', cost: 30, kind: 'stone', by_class: null },
    ],
  };
  const piece = { ...ANA.worn[0], set_class: 'samurai', grade: 'S' };
  await heroIn(a, { ...ANA, worn: [piece, ...ANA.worn.slice(1)], bell_recasts_free: 2, raid_lumes: 60 }, status);
  await until('hero pushed', () => visitor.has('hero').length >= 1);
  const shown = visitor.has('hero').at(-1).hero;
  assert.equal(shown.worn[0].set_class, 'samurai');
  assert.equal(shown.bell_recasts_free, 2);
  a.send(status);
  await until('channel pushed', () => visitor.has('channel').some((f) => f.status?.raid_exchange?.[0]?.by_class));
  const ch = visitor.has('channel').findLast((f) => f.status?.raid_exchange?.[0]?.by_class).status;
  assert.deepEqual(ch.raid_exchange[0].by_class.ninja, { id: 'capuz_do_sino_calado', name_pt: 'Capuz do Sino Calado', name_en: 'Silenced Bell Hood', icon: 'nin_capuz.png' });
  assert.equal(ch.raid_exchange[1].by_class, null);
  // An icon that is not a plain .png name refuses the frame.
  let bad = a.got.length;
  a.send({ ...status, raid_exchange: [{ ...status.raid_exchange[0], by_class: { ninja: { id: 'x', icon: '../a.png' } } }] });
  assert.equal((await a.next('error', bad)).about, 'channel');

  const s = await unlock(a);
  // The quote spends nothing, so a new browser may ask it at once.
  const quote = act(s.cookie, { type: 'raid_recast', target: { worn: 'weapon', fp: piece.fp }, class: 'ninja', quote: true });
  const f = await a.next('action');
  assert.equal(f.action.type, 'raid_recast');
  assert.equal(f.action.class, 'ninja');
  a.send({
    kind: 'action_result', id: f.id, ok: true, text_pt: 'Refundir: ...', text_en: 'Recast: ...', rev: 2,
    quote: { mode: 'recast', class: 'ninja', free: true, lumes_cost: 0, free_left: 2, result: { ...piece, set_class: 'ninja' } },
  });
  const q = (await quote).body.quote;
  assert.deepEqual([q.mode, q.class, q.free, q.free_left, q.result.set_class], ['recast', 'ninja', true, 2, 'ninja']);
  // The recast itself waits like the forge.
  offset += 2000;
  assert.equal((await act(s.cookie, { type: 'raid_recast', target: { worn: 'weapon', fp: piece.fp } })).body.code, 'too_new');
  offset += 11 * 60 * 1000;
  const done = act(s.cookie, { type: 'raid_recast', target: { worn: 'weapon', fp: piece.fp } });
  const g = await a.next('action', a.got.indexOf(f) + 1);
  a.send({ kind: 'action_result', id: g.id, ok: false, code: 'rule', rule: 'nothing_to_do', text_pt: 'x', text_en: 'y', rev: 2, quote: null });
  assert.equal((await done).body.rule, 'nothing_to_do');
  // New class offers pass; a bad class or target never reaches the app.
  offset += 2000;
  const buy = act(s.cookie, { type: 'raid_exchange', offer: 'guizo_calado' });
  const x = await a.next('action', a.got.indexOf(g) + 1);
  assert.equal(x.action.offer, 'guizo_calado');
  a.send({ kind: 'action_result', id: x.id, ok: false, code: 'rule', rule: 'not_enough_lumes', text_pt: 'x', text_en: 'y', rev: 2, quote: null });
  assert.equal((await buy).body.rule, 'not_enough_lumes');
  offset += 2000;
  const after = a.got.length;
  assert.equal((await act(s.cookie, { type: 'raid_recast', target: { worn: 'weapon', fp: piece.fp }, class: 'ronin' })).body.code, 'bad_request');
  offset += 2000;
  assert.equal((await act(s.cookie, { type: 'raid_recast', target: { bag: 0, fp: piece.fp } })).body.code, 'bad_request');
  offset += 2000;
  assert.equal((await act(s.cookie, { type: 'raid_recast', target: { worn: 'weapon', fp: piece.fp }, quote: 'yes' })).body.code, 'bad_request');
  assert.equal(a.got.slice(after).some((fr) => fr.kind === 'action'), false);
});

/** The app's `ranking` frame (add-chat-game-channel-ranking tasks §9.1). */
const RANKING = {
  kind: 'ranking',
  season: 3,
  week: '2026-W53',
  week_start_ms: 1798416000000,
  week_turns: 'first_live_after_monday',
  boards: {
    week: [[ANA.hero_id, 'ana_rpg', 'ninja', 34, 214], [BIA.hero_id, 'Bia', 'samurai', 30, 198]],
    season: [[BIA.hero_id, 'Bia', 'samurai', 30, 5120], [ANA.hero_id, 'ana_rpg', 'ninja', 34, 4980]],
    record: [[ANA.hero_id, 'ana_rpg', 'ninja', 34, 63]],
  },
  last_weeks: [{ week: '2026-W52', top: [[BIA.hero_id, 'Bia', 'samurai', 198]] }],
};

test('0.1.104: the ranking is checked, kept per channel, pushed to pages and sent on page open', async () => {
  await start();
  const visitor = await page();
  const a = await app();
  await heroIn(a, { ...ANA, rank: { week: [1, 214, 0, 0], season: [2, 4980, 140, 1], record: [1, 63, 0, 0], hidden: false } });
  await until('hero pushed', () => visitor.has('hero').length >= 1);
  assert.deepEqual(visitor.has('hero').at(-1).hero.rank, {
    week: [1, 214, 0, 0], season: [2, 4980, 140, 1], record: [1, 63, 0, 0], hidden: false,
  });
  // The design's 3-element place still reads (the step is 0).
  a.send({ kind: 'hero', hero: { ...ANA, rev: ANA.rev + 1, rank: { week: [12, 40, 18], hidden: true } } });
  await until('hero pushed again', () => visitor.has('hero').length >= 2);
  assert.deepEqual(visitor.has('hero').at(-1).hero.rank, { week: [12, 40, 18, 0], hidden: true });

  a.send(RANKING);
  await until('ranking pushed', () => visitor.has('ranking').length >= 1);
  const pushed = visitor.has('ranking').at(-1);
  assert.equal(pushed.channel, CH_A);
  const { kind, ...want } = RANKING;
  assert.equal(kind, 'ranking');
  assert.deepEqual(pushed.ranking, want);
  // The same frame again (the app's hello) is not pushed twice.
  a.send(RANKING);
  await sync(a);
  assert.equal(visitor.has('ranking').length, 1);

  // A page opened later gets it in the viewer payload, by socket and by HTTP.
  const later = await page(ANA_ACC, { ip: '10.0.0.10' });
  assert.deepEqual(later.has('viewer').at(-1).channels[0].ranking, want);
  const http = await api('GET', `/lume/v1/viewer/twitch/${ANA_ACC.user_id}`);
  assert.deepEqual(http.body.channels[0].ranking, want);

  // Long names are cut to 25 letters, never the whole frame lost.
  const long = 'ç'.repeat(30);
  a.send({ ...RANKING, boards: { ...RANKING.boards, week: [[ANA.hero_id, long, 'ninja', 34, 215]] } });
  await until('long name pushed', () => visitor.has('ranking').length >= 2);
  assert.equal(visitor.has('ranking').at(-1).ranking.boards.week[0][1], 'ç'.repeat(25));

  // Kept after the app leaves (offline pages still show it).
  a.socket.close();
  await until('app gone', () => visitor.has('channel').some((f) => f.online === false));
  const offline = await page(ANA_ACC, { ip: '10.0.0.11' });
  assert.equal(offline.has('viewer').at(-1).channels[0].ranking.boards.week[0][4], 215);

  // Bad shapes are refused with bad_frame; nothing reaches pages.
  const b = await app();
  const seen = visitor.has('ranking').length;
  const bads = [
    { ...RANKING, season: '3' },
    { ...RANKING, week: '2026-W53-too-long' },
    { ...RANKING, boards: { ...RANKING.boards, week: Array.from({ length: 21 }, () => RANKING.boards.week[0]) } },
    { ...RANKING, boards: { ...RANKING.boards, season: [[ANA.hero_id, 'ana', 'ninja', 34]] } },
    { ...RANKING, boards: { ...RANKING.boards, record: [[ANA.hero_id, 'ana', 'ninja', -1, 63]] } },
    { ...RANKING, boards: { ...RANKING.boards, record: [['x'.repeat(65), 'ana', 'ninja', 1, 63]] } },
    { ...RANKING, boards: { ...RANKING.boards, record: [[ANA.hero_id, 'a\u0007', 'ninja', 1, 63]] } },
    { ...RANKING, boards: { ...RANKING.boards, record: [[ANA.hero_id, 'ana', '<b>', 1, 63]] } },
    { ...RANKING, last_weeks: Array.from({ length: 5 }, () => RANKING.last_weeks[0]) },
    { ...RANKING, last_weeks: [{ week: '2026-W52', top: Array.from({ length: 4 }, () => RANKING.last_weeks[0].top[0]) }] },
  ];
  for (const bad of bads) {
    const after = b.got.length;
    b.send(bad);
    const error = await b.next('error', after);
    assert.deepEqual([error.code, error.about], ['bad_frame', 'ranking'], JSON.stringify(bad).slice(0, 120));
  }
  // Over 7.2 KB: too_big.
  const after = b.got.length;
  b.send({ ...RANKING, pad: 'x'.repeat(7400) });
  assert.equal((await b.next('error', after)).code, 'too_big');
  await sync(b);
  assert.equal(visitor.has('ranking').length, seen);
});

test('0.1.104: rank_visible passes with the game off and no live, and only as a boolean', async () => {
  await start();
  const a = await app();
  await heroIn(a, ANA, { ...CHANNEL, game_on: false, running: false, live_open: false });
  const s = await unlock(a);
  const pending = act(s.cookie, { type: 'rank_visible', visible: false });
  const f = await a.next('action');
  assert.deepEqual(f.action, { type: 'rank_visible', visible: false });
  a.send({
    kind: 'action_result', id: f.id, ok: true, rev: 2,
    text_pt: 'Você saiu do ranking deste canal. Continua jogando normalmente.',
    text_en: "You left this channel's ranking. You keep playing as usual.",
  });
  const answer = await pending;
  assert.equal(answer.status, 200);
  assert.equal(answer.body.ok, true);
  // Other actions still need the game and the live.
  offset += 2000;
  assert.equal((await act(s.cookie, EQUIP)).body.code, 'game_off');
  for (const bad of [{ type: 'rank_visible' }, { type: 'rank_visible', visible: 'no' }, { type: 'rank_visible', visible: 1 }]) {
    offset += 2000;
    assert.equal((await act(s.cookie, bad)).body.code, 'bad_request');
  }
});

test('0.1.105: ach_equip passes with the game off and no live; only a title id, a frame colour or ""', async () => {
  await start();
  const a = await app();
  await heroIn(a, ANA, { ...CHANNEL, game_on: false, running: false, live_open: false });
  const s = await unlock(a);
  for (const ok of [{ type: 'ach_equip', title: 'records_1' }, { type: 'ach_equip', frame: 'prata' }, { type: 'ach_equip', title: '', frame: '' }]) {
    offset += 2000;
    const after = a.got.length;
    const pending = act(s.cookie, ok);
    const f = await a.next('action', after);
    assert.deepEqual(f.action, ok);
    a.send({ kind: 'action_result', id: f.id, ok: true, rev: 2, text_pt: 'Pronto.', text_en: 'Done.' });
    const answer = await pending;
    assert.equal(answer.status, 200);
    assert.equal(answer.body.ok, true);
  }
  for (const bad of [
    { type: 'ach_equip' },
    { type: 'ach_equip', title: '<b>' },
    { type: 'ach_equip', title: 'x'.repeat(41) },
    { type: 'ach_equip', title: 3 },
    { type: 'ach_equip', frame: 'gold' },
    { type: 'ach_equip', frame: null },
  ]) {
    offset += 2000;
    assert.equal((await act(s.cookie, bad)).body.code, 'bad_request', JSON.stringify(bad));
  }
});

test('0.1.105: forge_quote fuse passes as { slot } or base + 1..9 distinct bag picks; the quote keeps gold and used', async () => {
  await start();
  const a = await app();
  await heroIn(a, ANA, CHANNEL);
  const s = await unlock(a);
  const fp = (n) => n.toString(16).padStart(16, '0');
  const picks = (...bags) => bags.map((bag) => ({ bag, fp: fp(bag) }));
  const oks = [
    { mode: 'fuse', slot: 'helm' },
    { mode: 'fuse', base: { worn: 'helm', fp: fp(99) }, with: picks(2, 5, 7, 9) },
    { mode: 'fuse', base: { bag: 3, fp: fp(3) }, with: picks(1) },
    { mode: 'fuse', base: { bag: 3, fp: fp(3) }, with: picks(1, 2, 4, 5, 6, 7, 8, 9, 10) },
  ];
  for (const ask of oks) {
    offset += 2000;
    const after = a.got.length;
    const pending = act(s.cookie, { type: 'forge_quote', ask });
    const f = await a.next('action', after);
    assert.deepEqual(f.action.ask, ask);
    const piece = { number: 2, fp: fp(2), slot: 'helm', rarity: 'legendary', grade: 'S', raid: 1, item_level: 80, plus: 2 };
    a.send({
      kind: 'action_result', id: f.id, ok: true, text_pt: 'ok', text_en: 'ok', rev: 2,
      quote: {
        quote_id: 'q_f', expires_in_ms: 60000, mode: 'fuse', essence_cost: 2000, gold_cost: 10000, stones_gain: 3, bulk_count: 4,
        result: { ...piece, grade: 'SS' }, target: piece, used: [piece, piece, piece, piece], needs_typed: 'FUNDIR',
        balance_after: { essence: 500, stones: 9, gold: 1234, cores: [0, 0, 0] },
      },
    });
    const q = (await pending).body.quote;
    assert.deepEqual([q.gold_cost, q.used.length, q.used[0].raid, q.result.grade, q.balance_after.gold, q.needs_typed], [10000, 4, 1, 'SS', 1234, 'FUNDIR']);
  }
  for (const ask of [
    { mode: 'fuse' },
    { mode: 'fuse', slot: 'boots' },
    { mode: 'fuse', slot: 'helm', base: { bag: 3, fp: fp(3) }, with: picks(1) },
    { mode: 'fuse', base: { bag: 3, fp: fp(3) } },
    { mode: 'fuse', base: { bag: 3, fp: fp(3) }, with: [] },
    { mode: 'fuse', base: { bag: 3, fp: fp(3) }, with: picks(1, 2, 4, 5, 6, 7, 8, 9, 10, 11) },
    { mode: 'fuse', base: { bag: 3, fp: fp(3) }, with: picks(1, 1) },
    { mode: 'fuse', base: { bag: 3, fp: fp(3) }, with: picks(1, 3) },
    { mode: 'fuse', base: { worn: 'boots', fp: fp(3) }, with: picks(1) },
    { mode: 'fuse', base: { bag: 3, fp: 'x' }, with: picks(1) },
    { mode: 'fuse', base: { bag: 3, fp: fp(3) }, with: [{ bag: 0, fp: fp(1) }] },
    { mode: 'fuse', base: { bag: 3, fp: fp(3) }, with: [{ worn: 'helm', fp: fp(1) }] },
  ]) {
    offset += 2000;
    assert.equal((await act(s.cookie, { type: 'forge_quote', ask })).body.code, 'bad_request', JSON.stringify(ask));
  }
});

// ---------------------------------------------------------------------------------------------
// Pre-release review fixes (docs-guia/painel-0.1.98.md: C1, M1–M5).

/** One round trip: the relay has handled every frame sent before it. */
async function sync(theApp) {
  const after = theApp.got.length;
  theApp.send({ kind: 'sessions_query', req: `sync${Math.random()}`, accounts: [ANA_ACC] });
  await theApp.next('sessions', after);
  return theApp.got.slice(after);
}

test('C1: a full disk drops the one frame, never the relay; Kick/TikTok side stays up', async () => {
  // max_page_count clamps to the pages the schema already uses: any growth is SQLITE_FULL.
  await start({ maxPageCount: 1 });
  const a = await app();
  const big = { ...ANA, bag: Array.from({ length: 40 }, (_, i) => ({ ...ANA.bag[0], number: i + 1 })) };
  const after = a.got.length;
  a.send({ kind: 'hero', hero: big });
  const error = await a.next('error', after);
  assert.equal(error.code, 'storage_full');
  assert.equal(error.about, 'hero');
  assert.ok(logs.some((l) => /lume app hero failed: .*\(sqlite 13\)/.test(l)), logs.join('\n'));
  assert.equal(lume.hub.stats().storage_full, true);
  // Still alive: the relay's own routes, the Lume's reads, and the same app socket.
  assert.equal((await fetch(`${base}/health`)).status, 200);
  assert.equal((await api('GET', '/lume/v1/viewer/twitch/40213377')).status, 200);
  const later = a.got.length;
  a.send({ kind: 'hero', hero: BIA });
  assert.equal((await a.next('error', later)).code, 'storage_full');
  assert.equal(a.closed.code, null);
});

test('C1: per-channel hero and byte caps, and the database byte guard, refuse new heroes', async () => {
  await start({ limits: { maxHeroesPerChannel: 2 } });
  let a = await app();
  await heroIn(a);
  a.send({ kind: 'hero', hero: BIA });
  let after = a.got.length;
  a.send({ kind: 'hero', hero: { ...BIA, hero_id: 'third-hero', accounts: [{ platform: 'kick', user_id: '777' }] } });
  assert.deepEqual(await a.next('error', after), { kind: 'error', code: 'channel_full', about: 'hero' });
  assert.equal(lume.db.hero(CH_A, 'third-hero'), null);
  // A hero already stored still updates.
  after = a.got.length;
  a.send({ kind: 'hero', hero: { ...ANA, rev: ANA.rev + 1, gold: 999 } });
  assert.equal((await sync(a)).some((f) => f.kind === 'error'), false);
  await relay.close();

  await start({ limits: { maxChannelBytes: JSON.stringify(ANA).length + 200 } });
  a = await app();
  await heroIn(a);
  after = a.got.length;
  a.send({ kind: 'hero', hero: BIA });
  assert.equal((await a.next('error', after)).code, 'channel_full');
  await relay.close();

  await start({ limits: { maxDbBytes: 1 } });
  a = await app();
  after = a.got.length;
  a.send({ kind: 'hero', hero: ANA });
  assert.equal((await a.next('error', after)).code, 'storage_full');
  assert.equal(lume.db.hero(CH_A, ANA.hero_id), null);
});

test('C1: a stored row that no longer parses reads as missing instead of failing', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  const s = await unlock(a);
  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(join(dir, 'lume.db'));
  raw.prepare('UPDATE heroes SET json = ? WHERE hero_id = ?').run('{broken', ANA.hero_id);
  raw.close();
  const view = await api('GET', '/lume/v1/viewer/twitch/40213377');
  assert.equal(view.status, 200);
  assert.deepEqual(view.body.channels, []);
  assert.equal((await act(s.cookie, EQUIP)).body.code, 'not_owner');
});

test('C1: crash guards log name and frames only, never the message, and keep running', async () => {
  const { EventEmitter } = await import('node:events');
  const { installCrashGuards } = await import('../src/guards.js');
  const proc = new EventEmitter();
  const lines = [];
  installCrashGuards(proc, { error: (l) => lines.push(l) });
  proc.emit('uncaughtException', new TypeError('token=sk_live_secret'));
  proc.emit('unhandledRejection', Object.assign(new Error('https://x/?key=secret'), { code: 'ERR_X' }));
  proc.emit('unhandledRejection', 'just a string');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^uncaught exception \(kept running\): TypeError\n\s+at /);
  assert.match(lines[1], /Error ERR_X/);
  assert.equal(lines.join('\n').includes('secret'), false);
});

test('M1: heroes, channels and answers are checked field by field before any page sees them', async () => {
  await start();
  const visitor = await page();
  const a = await app();
  a.send(CHANNEL);
  const refused = async (hero) => {
    const after = a.got.length;
    a.send({ kind: 'hero', hero });
    const got = await sync(a);
    return got.some((f) => f.kind === 'error' && f.code === 'bad_frame' && f.about === 'hero');
  };
  const attrs = { ...ANA.attributes, for: { ...ANA.attributes.for, cap: '<a href="https://evil">ganhe</a>' } };
  assert.equal(await refused({ ...ANA, attributes: attrs }), true);
  assert.equal(await refused({ ...ANA, essence: '<b>1</b>' }), true);
  assert.equal(await refused({ ...ANA, cores: ['<i>', 0, 0] }), true);
  assert.equal(await refused({ ...ANA, name: 'x'.repeat(101) }), true);
  assert.equal(await refused({ ...ANA, bag: [{ ...ANA.bag[0], item_level: '9<script>' }] }), true);
  assert.equal(await refused({ ...ANA, attributes: { ...ANA.attributes, hp: { points: 1 } } }), true);
  assert.equal(visitor.has('hero').length, 0);
  // Unknown fields: numbers and booleans pass, anything else is dropped.
  assert.equal(await refused({ ...ANA, evil: '<img src=x>', blob: { a: 1 }, new_number: 7, new_flag: true }), false);
  await until('pushed', () => visitor.has('hero').length === 1);
  const shown = visitor.has('hero')[0].hero;
  assert.equal('evil' in shown || 'blob' in shown, false);
  assert.equal(shown.new_number, 7);
  assert.equal(shown.new_flag, true);
  assert.equal(shown.worn[0].affixes[0].text_pt, '+4 AGI');

  // Channel: links must be https, numbers numbers.
  let after = a.got.length;
  a.send({ ...CHANNEL, platforms: [{ platform: 'twitch', name: 'x', url: 'javascript:alert(1)', live: true }] });
  assert.equal((await a.next('error', after)).about, 'channel');
  after = a.got.length;
  a.send({ ...CHANNEL, zone: '<b>4</b>' });
  assert.equal((await a.next('error', after)).about, 'channel');

  // Answers: a quote with a non-number balance reads as no answer.
  a.send(CHANNEL);
  const s = await unlock(a);
  const pending = act(s.cookie, { type: 'forge_quote', ask: { mode: 'recycle', bag: 1, fp: '0011223344556677' } });
  const f = await a.next('action');
  after = a.got.length;
  a.send({
    kind: 'action_result', id: f.id, ok: true, text_pt: 'ok', text_en: 'ok', rev: 1,
    quote: { quote_id: 'q_1', mode: 'recycle', balance_after: { essence: '<a href=x>256</a>', cores: [0, 0, 0] } },
  });
  assert.equal((await pending).body.code, 'no_answer');
  assert.equal((await a.next('error', after)).about, 'action_result');
  // A good one passes with only its known fields.
  offset += 2000;
  const good = act(s.cookie, { type: 'forge_quote', ask: { mode: 'recycle', bag: 1, fp: '0011223344556677' } });
  const g = await a.next('action', a.got.indexOf(f) + 1);
  a.send({
    kind: 'action_result', id: g.id, ok: true, text_pt: 'ok', text_en: 'ok', rev: 1, junk: '<b>',
    quote: { quote_id: 'q_2', mode: 'recycle', essence_gain: 20, cores_cost: null, balance_after: { essence: 256, cores: [0, 0, 0] } },
  });
  const body = (await good).body;
  assert.equal(body.quote.balance_after.essence, 256);
  assert.equal('junk' in body, false);
});

test('M2: an app only claims, queries or revokes viewers with a hero in its own channel', async () => {
  await start();
  const a = await app();
  const b = await app(token({ sub: SUB_B }));
  // No hero yet in A: the claim says so and leaves the code usable.
  const started = await api('POST', '/lume/v1/unlock', { ip: '10.0.8.1' });
  let after = a.got.length;
  a.send({ kind: 'claim', req: 'early', code: started.body.code, ...ANA_ACC, name: 'ana' });
  assert.equal((await a.next('claim_result', after)).code, 'no_hero');
  await heroIn(a);
  after = a.got.length;
  a.send({ kind: 'claim', req: 'now', code: started.body.code, ...ANA_ACC, name: 'ana' });
  assert.equal((await a.next('claim_result', after)).ok, true);
  const pending = cookieValue(started.cookies, 'ezs_lume_unlock');
  const s = { cookie: cookieValue((await api('GET', '/lume/v1/unlock', { cookie: pending, ip: '10.0.8.1' })).cookies, 'ezs_lume') };
  assert.ok(s.cookie);

  // Channel B never had ANA: it can't claim her, see her sessions, or end them.
  const code2 = (await api('POST', '/lume/v1/unlock', { ip: '10.0.8.2' })).body.code;
  after = b.got.length;
  b.send({ kind: 'claim', req: 'steal', code: code2, ...ANA_ACC, name: 'ana' });
  assert.equal((await b.next('claim_result', after)).code, 'no_hero');
  after = b.got.length;
  b.send({ kind: 'sessions_query', req: 'q', accounts: [ANA_ACC] });
  assert.deepEqual((await b.next('sessions', after)).sessions, []);
  after = b.got.length;
  b.send({ kind: 'revoke', req: 'r', accounts: [ANA_ACC] });
  assert.equal((await b.next('revoke_result', after)).revoked, 0);
  assert.equal((await api('GET', '/lume/v1/sessions', { cookie: s.cookie })).status, 200);

  // Once ANA plays in B, B's own session for her is separate: neither page lists the other's.
  await heroIn(b);
  offset += 2000;
  const inB = await unlock(b, ANA_ACC, { ip: '10.0.8.3' });
  const listA = (await api('GET', '/lume/v1/sessions', { cookie: s.cookie })).body.sessions;
  assert.deepEqual(listA.map((x) => x.current), [true]);
  const listB = (await api('GET', '/lume/v1/sessions', { cookie: inB.cookie })).body.sessions;
  assert.deepEqual(listB.map((x) => x.channels), [[CH_B]]);
  // B's revoke ends B's session only.
  after = b.got.length;
  b.send({ kind: 'revoke', req: 'r2', accounts: [ANA_ACC] });
  assert.equal((await b.next('revoke_result', after)).revoked, 1);
  assert.equal((await api('GET', '/lume/v1/sessions', { cookie: s.cookie })).status, 200);
  assert.equal((await api('GET', '/lume/v1/sessions', { cookie: inB.cookie })).body.code, 'session_revoked');
  // 3 sessions per (account, channel): more claims in A don't evict a session of B.
  offset += 2000;
  const keepB = await unlock(b, ANA_ACC, { ip: '10.0.8.4' });
  for (let i = 0; i < 3; i += 1) {
    offset += 2000;
    await unlock(a, ANA_ACC, { ip: `10.0.8.${10 + i}` });
  }
  assert.equal((await api('GET', '/lume/v1/sessions', { cookie: keepB.cookie })).status, 200);
});

test('M2: private at once; public again only from a session one day old or unlocked in 2 channels', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  const s = await unlock(a);
  assert.equal((await api('PUT', '/lume/v1/privacy', { cookie: s.cookie, body: { private: true } })).status, 200);
  const early = await api('PUT', '/lume/v1/privacy', { cookie: s.cookie, body: { private: false } });
  assert.equal(early.status, 403);
  assert.equal(early.body.code, 'too_new_public');
  assert.ok(early.body.retry_after_ms > 23 * 60 * 60 * 1000);
  assert.equal(lume.db.isPrivate('twitch', '40213377'), true);
  // Unlocked in a second channel: allowed at once.
  const b = await app(token({ sub: SUB_B }));
  await heroIn(b);
  offset += 2000;
  const both = await unlock(b, ANA_ACC, { cookie: s.cookie, ip: '10.0.9.2' });
  assert.equal((await api('PUT', '/lume/v1/privacy', { cookie: both.cookie, body: { private: false } })).status, 200);
  assert.equal((await api('PUT', '/lume/v1/privacy', { cookie: both.cookie, body: { private: true } })).status, 200);
  // A one-channel session after a day: allowed.
  offset += 2000;
  const other = await unlock(a, ANA_ACC, { ip: '10.0.9.3' });
  assert.equal((await api('PUT', '/lume/v1/privacy', { cookie: other.cookie, body: { private: false } })).status, 403);
  offset += 24 * 60 * 60 * 1000 + 1000;
  assert.equal((await api('PUT', '/lume/v1/privacy', { cookie: other.cookie, body: { private: false } })).status, 200);
});

test('M3: repeats are not written, snapshot changes are coalesced and flushed in batches', async () => {
  await start({ limits: { flushMs: 60_000 } });
  const visitor = await page();
  const a = await app();
  let single = 0;
  let batches = [];
  const putHero = lume.db.putHero.bind(lume.db);
  const putHeroes = lume.db.putHeroes.bind(lume.db);
  lume.db.putHero = (...args) => (single += 1, putHero(...args));
  lume.db.putHeroes = (batch) => (batches.push(batch.length), putHeroes(batch));
  await heroIn(a);
  assert.equal(single, 1);
  await until('first push', () => visitor.has('hero').length === 1);
  // A reconnect resends the same snapshot: no write, no push.
  a.send({ kind: 'hero', hero: ANA });
  await sync(a);
  assert.equal(single, 1);
  assert.equal(visitor.has('hero').length, 1);
  // Numbers only: pushed at once, written later, latest wins.
  for (let i = 1; i <= 3; i += 1) a.send({ kind: 'hero', hero: { ...ANA, rev: ANA.rev + i, gold: 500 + i } });
  await sync(a);
  await until('pushed', () => visitor.has('hero').length === 4);
  assert.equal(single, 1);
  assert.equal(lume.hub.stats().pending_writes, 1);
  assert.equal(lume.db.hero(CH_A, ANA.hero_id).hero.gold, 412);
  // Reads see the newest snapshot before it is written.
  assert.equal((await api('GET', '/lume/v1/viewer/twitch/40213377')).body.channels[0].hero.gold, 503);
  lume.hub.flush();
  assert.deepEqual(batches, [1]);
  assert.equal(lume.db.hero(CH_A, ANA.hero_id).hero.gold, 503);
  // New accounts are written at once (lookups by account must see them).
  a.send({ kind: 'hero', hero: { ...ANA, rev: ANA.rev + 9, accounts: [...ANA.accounts, { platform: 'kick', user_id: '55' }] } });
  await sync(a);
  assert.equal(single, 2);
  assert.equal(lume.db.accountsOf('kick', '55').length, 1);
});

test('M3: the timer flushes in small batches and close() writes what is left', async () => {
  await start({ limits: { flushMs: 30, flushBatch: 2 } });
  const a = await app();
  const heroes = Array.from({ length: 5 }, (_, i) => ({ ...ANA, hero_id: `h${i}`, accounts: [{ platform: 'kick', user_id: `9${i}` }] }));
  for (const h of heroes) a.send({ kind: 'hero', hero: h });
  await sync(a);
  const sizes = [];
  const putHeroes = lume.db.putHeroes.bind(lume.db);
  lume.db.putHeroes = (batch) => (sizes.push(batch.length), putHeroes(batch));
  for (const h of heroes) a.send({ kind: 'hero', hero: { ...h, rev: h.rev + 1, gold: 1 } });
  await sync(a);
  await until('flushed', () => lume.hub.stats().pending_writes === 0);
  assert.deepEqual(sizes, [2, 2, 1]);
  assert.ok(heroes.every((h) => lume.db.hero(CH_A, h.hero_id).hero.gold === 1));
  a.send({ kind: 'hero', hero: { ...heroes[0], rev: heroes[0].rev + 2, gold: 2 } });
  await sync(a);
  const { db } = lume;
  const { hub } = lume;
  hub.close();
  assert.equal(db.hero(CH_A, 'h0').hero.gold, 2);
});

test('M4: limits count per IPv6 /64, unlock codes have a global cap, page sockets too', async () => {
  const { netOf } = await import('../src/lume/http.js');
  assert.equal(netOf('203.0.113.7'), '203.0.113.7');
  assert.equal(netOf('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(netOf('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
  assert.equal(netOf('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff'), '2001:db8:1:2::/64');

  await start({ limits: { maxPendingUnlocks: 7, pageSocketsPerNet: 2, pageSocketsTotal: 3 } });
  for (let i = 1; i <= 5; i += 1) {
    assert.equal((await api('POST', '/lume/v1/unlock', { ip: `2001:db8:1:2::${i}` })).status, 200);
  }
  assert.equal((await api('POST', '/lume/v1/unlock', { ip: '2001:db8:1:2:ffff::9' })).status, 429);
  assert.equal((await api('POST', '/lume/v1/unlock', { ip: '2001:db8:1:3::1' })).status, 200);
  assert.equal((await api('POST', '/lume/v1/unlock', { ip: '2001:db8:1:4::1' })).status, 200);
  const full = await api('POST', '/lume/v1/unlock', { ip: '2001:db8:1:5::1' });
  assert.equal(full.status, 503);
  assert.equal(full.body.code, 'busy');
  assert.ok(full.body.text_pt && full.body.text_en);

  await page(ANA_ACC, { ip: '2001:db8:9:9::1' });
  const p2 = await page(ANA_ACC, { ip: '2001:db8:9:9::2' });
  await assert.rejects(page(ANA_ACC, { ip: '2001:db8:9:9::3' }), (e) => e.status === 429);
  await page(ANA_ACC, { ip: '198.51.100.1' });
  await assert.rejects(page(ANA_ACC, { ip: '198.51.100.2' }), (e) => e.status === 503);
  // Pages never send much: a big message closes that socket.
  const closed = new Promise((resolve) => p2.socket.on('close', resolve));
  p2.socket.send('x'.repeat(4096));
  assert.equal(await closed, 1009);
});

test('M5: wrong codes are held per viewer and per code, not per channel', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  const claim = async (req, code, account) => {
    const after = a.got.length;
    a.send({ kind: 'claim', req, code, ...account, name: 'x' });
    return (await a.next('claim_result', after)).code ?? 'ok';
  };
  const troll = { platform: 'kick', user_id: '666' };
  for (let i = 0; i < 3; i += 1) assert.notEqual(await claim(`t${i}`, `11111${i}`, troll), 'rate_limited');
  assert.equal(await claim('t3', '111119', troll), 'rate_limited');
  // Everyone else still unlocks.
  const started = await api('POST', '/lume/v1/unlock', { ip: '10.0.10.1' });
  assert.equal(await claim('ana', started.body.code, ANA_ACC), 'ok');
  // The same wrong code from many accounts is held too (a script guessing one code).
  for (let i = 0; i < 3; i += 1) await claim(`c${i}`, '424242', { platform: 'kick', user_id: `70${i}` });
  assert.equal(await claim('c3', '424242', { platform: 'kick', user_id: '709' }), 'rate_limited');
  assert.equal(await claim('c4', '434343', { platform: 'kick', user_id: '709' }), 'no_hero');
});

test('M5: the channel ceiling is high but still there', async () => {
  await start({ limits: { claimFailsPerChannelMinute: 4 } });
  const a = await app();
  const claim = async (req, code, account) => {
    const after = a.got.length;
    a.send({ kind: 'claim', req, code, ...account, name: 'x' });
    return (await a.next('claim_result', after)).code;
  };
  for (let i = 0; i < 4; i += 1) await claim(`x${i}`, `50000${i}`, { platform: 'kick', user_id: `80${i}` });
  assert.equal(await claim('x9', '599999', { platform: 'kick', user_id: '899' }), 'rate_limited');
});

test('0.1.105: style_* pass to the app; style_buy waits like a forge confirm, the quote and wear do not', async () => {
  await start();
  const a = await app();
  await heroIn(a);
  const s = await unlock(a);
  const pass = async (action) => {
    offset += 2000;
    const after = a.got.length;
    const pending = act(s.cookie, action);
    const f = await a.next('action', after);
    assert.deepEqual(f.action, action);
    a.send({ kind: 'action_result', id: f.id, ok: true, rev: 2, text_pt: 'Pronto.', text_en: 'Done.' });
    assert.equal((await pending).status, 200);
  };
  await pass({ type: 'style_quote', item: 'color_jade' });
  await pass({ type: 'style_wear', item: 'title_lamina_firme' });
  await pass({ type: 'style_off', kind: 'name_color' });
  offset += 2000;
  const buy = { type: 'style_buy', item: 'color_jade', fp: '0123456789abcdef' };
  assert.equal((await act(s.cookie, buy)).body.code, 'too_new');
  offset += 11 * 60 * 1000;
  await pass(buy);
  offset += 2000;
  assert.equal((await act(s.cookie, { type: 'style_buy', item: 'color_jade', fp: 'nope' })).body.code, 'bad_request');
});