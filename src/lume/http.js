// "Meu Lume" over HTTP: the page's REST calls, CORS, cookies, and the two WebSocket upgrades
// (`/lume/v1/app` for the streamer's app, `/lume/v1/socket` for viewer pages). Design §7.
import { join } from 'node:path';
import { WebSocketServer } from 'ws';

import { KeyRing, TokenError } from './auth.js';
import { LumeDb } from './db.js';
import { Hub, httpStatusOf, LIMITS, refusal } from './hub.js';
import { channelKey, isPlatform, isSlug, isUserId } from './ids.js';

const MAX_BODY = 16 * 1024;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const SESSION_COOKIE = 'ezs_lume';
const UNLOCK_COOKIE = 'ezs_lume_unlock';
const SESSION_MAX_AGE = 7_776_000;
const DEFAULT_ORIGINS = ['https://ezstreams.pro', 'https://preview.ezstreams.pages.dev'];
const DEV_ORIGIN = 'http://localhost:4321';

const isLocalUrl = (url) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(url ?? '');

/** "Chrome · Android": enough to tell browsers apart in a list, nothing more. */
export function uaSummary(ua = '') {
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /SamsungBrowser\//.test(ua)
          ? 'Samsung Internet'
          : /Chrome\/|CriOS\//.test(ua)
            ? 'Chrome'
            : /Safari\//.test(ua)
              ? 'Safari'
              : 'Navegador';
  const os = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod/.test(ua)
      ? 'iOS'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /CrOS/.test(ua)
            ? 'ChromeOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : '?';
  return `${browser} · ${os}`;
}

function cookiesOf(request) {
  const out = {};
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    if (name === SESSION_COOKIE || name === UNLOCK_COOKIE) out[name] = part.slice(at + 1).trim();
  }
  return out;
}

const addressOf = (request) => request.headers['fly-client-ip'] ?? request.socket.remoteAddress ?? 'unknown';

/**
 * The network a limit counts against (M4): an IPv4 address as is, an IPv6 address by its /64
 * (one host gets a whole /64, so per-address limits would mean nothing there).
 */
export function netOf(address) {
  let a = String(address ?? '').trim().toLowerCase();
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
  a = a.split('%')[0];
  const mapped = a.match(/^(?:0{0,4}:){0,5}(?:0{0,4}:)?:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return mapped[1];
  if (!a.includes(':')) return a || 'unknown';
  const halves = a.split('::');
  if (halves.length > 2) return a;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? Array(Math.max(0, 8 - left.length - right.length)).fill('0') : [];
  const groups = [...left, ...fill, ...right].slice(0, 4);
  if (groups.length < 4 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return a;
  return `${groups.map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

class BadRequest extends Error {}

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new BadRequest('too big'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new BadRequest('not json'));
      }
    });
    request.on('error', reject);
  });
}

/**
 * Everything "Meu Lume" needs, from the environment (see README). Options for tests and the fake
 * scripts: `keys` ([{kid, x}] instead of the pinned production keys), `dbPath`, `now`,
 * `actionTimeoutMs`, `log`.
 */
export function createLume({
  publicUrl,
  dataDir = '/data',
  env = 'prod',
  keysUrl = 'https://api.ezstreams.pro/v1/keys',
  origins = null,
  dev = false,
  devJwks = null,
  keys = null,
  dbPath = null,
  now = Date.now,
  actionTimeoutMs = 8000,
  log = console,
  limits = {},
  maxPageCount = null,
}) {
  const local = isLocalUrl(publicUrl);
  if (devJwks && !(dev && local)) {
    throw new Error('LUME_DEV_JWKS needs LUME_DEV=1 and a localhost PUBLIC_URL');
  }
  const allowed = new Set(origins ?? DEFAULT_ORIGINS);
  if (dev) allowed.add(DEV_ORIGIN);
  const secure = !(dev && local);
  const keyRing = new KeyRing({ keys, url: keys ? null : keysUrl || null, devFile: devJwks, now });
  const db = new LumeDb(dbPath ?? join(dataDir, 'lume.db'), { maxPageCount });
  const hub = new Hub({ db, keys: keyRing, env, now, actionTimeoutMs, log, limits });
  // M4: pages never send anything big; the app sends a hero of up to 34 KB.
  const appSockets = new WebSocketServer({ noServer: true, maxPayload: 40 * 1024 });
  const pageSockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });

  const cookie = (name, value, maxAge) =>
    `${name}=${value}; Path=/lume/v1; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;

  const send = (response, status, body, cookies = []) => {
    const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
    if (cookies.length) headers['Set-Cookie'] = cookies;
    response.writeHead(status, headers);
    response.end(JSON.stringify(body));
  };
  const fail = (response, code, extra) => send(response, httpStatusOf(code), refusal(code, extra));

  const cors = (request, response) => {
    const origin = request.headers.origin;
    if (!origin || !allowed.has(origin)) return false;
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Access-Control-Allow-Credentials', 'true');
    response.setHeader('Vary', 'Origin');
    return true;
  };

  const limited = (response, key, limit, windowMs) => {
    const wait = hub.windows.hit(key, limit, windowMs);
    if (wait > 0) fail(response, 'rate_limited', { retryAfterMs: wait });
    return wait > 0;
  };

  /** The cookie session, with the cookie sent again (sliding 90 days) at most once a day. */
  const sessionOf = (request) => {
    const token = cookiesOf(request)[SESSION_COOKIE];
    const state = hub.sessionFor(token);
    const cookies = [];
    if (state.state === 'ok' && hub.touch(state.session)) {
      cookies.push(cookie(SESSION_COOKIE, token, SESSION_MAX_AGE));
    }
    return { ...state, cookies };
  };

  const editsLimited = (response, session) =>
    limited(response, `edit:${session.hash}`, 10, MINUTE);

  const routes = async (request, response, url) => {
    const path = url.pathname;
    const method = request.method;
    const ip = netOf(addressOf(request));

    if (method === 'OPTIONS') {
      if (!cors(request, response)) {
        response.writeHead(403, { 'Cache-Control': 'no-store' });
        return response.end();
      }
      response.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Lume',
        'Access-Control-Max-Age': '600',
        'Cache-Control': 'no-store',
      });
      return response.end();
    }
    const originOk = cors(request, response);
    // CSRF: every write needs an allowed Origin and the custom header (forces a preflight).
    if (method !== 'GET' && (!originOk || request.headers['x-lume'] !== '1')) {
      return fail(response, 'bad_request');
    }

    let found;
    if (method === 'GET' && (found = path.match(/^\/lume\/v1\/viewer\/([^/]+)\/([^/]+)$/))) {
      if (limited(response, `get:${ip}`, 60, MINUTE)) return;
      let platform;
      let userId;
      try {
        platform = decodeURIComponent(found[1]);
        userId = decodeURIComponent(found[2]);
      } catch {
        return fail(response, 'bad_request');
      }
      if (!isPlatform(platform) || !isUserId(userId)) return fail(response, 'bad_request');
      const session = sessionOf(request);
      const me = session.state === 'ok' ? hub.meOf(session.session) : null;
      return send(response, 200, hub.viewerPayload(platform, userId, me).payload, session.cookies);
    }
    if (method === 'GET' && (found = path.match(/^\/lume\/v1\/short\/([^/]+)$/))) {
      if (limited(response, `get:${ip}`, 60, MINUTE)) return;
      const account = isSlug(found[1]) ? db.bySlug(found[1]) : null;
      return account ? send(response, 200, account) : fail(response, 'not_found');
    }
    if (path === '/lume/v1/unlock' && method === 'POST') {
      if (limited(response, `unlock-m:${ip}`, 5, MINUTE) || limited(response, `unlock-h:${ip}`, 30, HOUR)) return;
      const jar = cookiesOf(request);
      const current = hub.sessionFor(jar[SESSION_COOKIE]);
      const started = hub.startUnlock({
        ua: uaSummary(request.headers['user-agent']),
        browserHash: current.state === 'ok' ? current.session.hash : null,
        replaces: jar[UNLOCK_COOKIE],
      });
      if (!started) return fail(response, 'busy');
      return send(response, 200, { code: started.code, expires_in_ms: started.expires_in_ms }, [
        cookie(UNLOCK_COOKIE, started.id, LIMITS.unlockTtlMs / 1000),
      ]);
    }
    if (path === '/lume/v1/unlock' && method === 'GET') {
      const id = cookiesOf(request)[UNLOCK_COOKIE];
      if (id && limited(response, `poll:${id}`, 1, 1500)) return;
      const polled = hub.pollUnlock(id);
      if (polled.state !== 'done') return send(response, 200, { state: polled.state });
      const cookies = [cookie(UNLOCK_COOKIE, '', 0)];
      if (polled.token) cookies.push(cookie(SESSION_COOKIE, polled.token, SESSION_MAX_AGE));
      return send(response, 200, { state: 'done', me: polled.me }, cookies);
    }
    if (path === '/lume/v1/action' && method === 'POST') {
      let body;
      try {
        body = await readJson(request);
      } catch {
        return fail(response, 'bad_request');
      }
      const session = sessionOf(request);
      const { status, body: answer } = await hub.action(session, body);
      return send(response, status, answer, session.cookies);
    }

    // Everything below needs the session cookie.
    const signedIn = [
      'GET /lume/v1/sessions',
      'POST /lume/v1/sessions/revoke-all',
      'POST /lume/v1/logout',
      'PUT /lume/v1/privacy',
    ];
    const sidMatch = method === 'DELETE' && path.match(/^\/lume\/v1\/sessions\/([0-9a-f]{12})$/);
    if (!signedIn.includes(`${method} ${path}`) && !sidMatch) return fail(response, 'not_found');
    const state = sessionOf(request);
    if (state.state === 'none') return fail(response, 'not_signed_in');
    if (state.state !== 'ok') return fail(response, 'session_revoked');
    const session = state.session;
    const clear = cookie(SESSION_COOKIE, '', 0);

    if (method === 'GET' && path === '/lume/v1/sessions') {
      const list = hub.sessionsSharing(session).map((s) => ({
        sid: s.sid,
        ua: s.ua,
        current: s.hash === session.hash,
        created_ms: s.created_ms,
        used_ms: s.used_ms,
        channels: s.channels,
      }));
      return send(response, 200, { sessions: list }, state.cookies);
    }
    if (editsLimited(response, session)) return;
    if (sidMatch) {
      const target = hub.sessionsSharing(session).find((s) => s.sid === sidMatch[1]);
      if (!target) return fail(response, 'not_found');
      hub.revokeSessions([target.hash]);
      return send(response, 200, { ok: true }, target.hash === session.hash ? [clear] : state.cookies);
    }
    if (path === '/lume/v1/sessions/revoke-all') {
      const all = hub.sessionsSharing(session).map((s) => s.hash);
      hub.revokeSessions(all);
      return send(response, 200, { ok: true, revoked: all.length }, [clear]);
    }
    if (path === '/lume/v1/logout') {
      hub.revokeSessions([session.hash]);
      return send(response, 200, { ok: true }, [clear]);
    }
    // PUT privacy
    let body;
    try {
      body = await readJson(request);
    } catch {
      return fail(response, 'bad_request');
    }
    if (typeof body?.private !== 'boolean') return fail(response, 'bad_request');
    // M2: private at once; public again only from a session that proved more than one claim.
    if (!body.private && db.isPrivate(session.platform, session.user_id)) {
      const wait = hub.publicWait(session);
      if (wait > 0) return fail(response, 'too_new_public', { retryAfterMs: wait });
    }
    db.setPrivate(session.platform, session.user_id, body.private);
    hub.privacyChanged({ platform: session.platform, user_id: session.user_id });
    return send(response, 200, { ok: true, private: body.private }, state.cookies);
  };

  /** Path template for logs: never ids, names or codes. */
  const template = (path) =>
    path
      .replace(/^\/lume\/v1\/viewer\/.*/, '/lume/v1/viewer/:platform/:user_id')
      .replace(/^\/lume\/v1\/short\/.*/, '/lume/v1/short/:slug')
      .replace(/^\/lume\/v1\/sessions\/(?!revoke-all$).*/, '/lume/v1/sessions/:sid');

  const handle = async (request, response, url) => {
    try {
      await routes(request, response, url);
    } catch (error) {
      log.error(`lume ${request.method} ${template(url.pathname)} failed: ${error?.name ?? 'error'}`);
      if (!response.headersSent) fail(response, 'bad_request');
      else response.end();
    }
  };

  const refuse = (raw, status) => {
    raw.write(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    raw.destroy();
  };

  /** True when the path is one of ours. */
  const upgrade = (request, raw, head, url) => {
    if (url.pathname === '/lume/v1/app') {
      const header = request.headers.authorization ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : null;
      hub
        .verifyToken(token)
        .then((claims) => {
          appSockets.handleUpgrade(request, raw, head, (socket) => {
            try {
              hub.attachApp(socket, { channel: channelKey(claims.sub), sub: claims.sub, expMs: claims.expMs });
            } catch (error) {
              log.error(`lume app attach failed: ${error?.name ?? 'error'}`);
              socket.close(1011, 'unavailable');
            }
          });
        })
        .catch((error) => {
          if (!(error instanceof TokenError)) log.error(`lume app upgrade failed: ${error?.name}`);
          refuse(raw, 401);
        });
      return true;
    }
    if (url.pathname === '/lume/v1/socket') {
      const origin = request.headers.origin;
      if (!origin || !allowed.has(origin)) {
        refuse(raw, 403);
        return true;
      }
      const platform = url.searchParams.get('platform');
      const userId = url.searchParams.get('user_id');
      if (!isPlatform(platform) || !isUserId(userId)) {
        refuse(raw, 400);
        return true;
      }
      const net = netOf(addressOf(request));
      const room = hub.pageSocketRoom(net);
      if (room) {
        refuse(raw, room);
        return true;
      }
      let state;
      try {
        state = hub.sessionFor(cookiesOf(request)[SESSION_COOKIE]);
      } catch (error) {
        log.error(`lume page upgrade failed: ${error?.name ?? 'error'}`);
        refuse(raw, 503);
        return true;
      }
      pageSockets.handleUpgrade(request, raw, head, (socket) => {
        try {
          hub.attachPage(socket, { platform, userId, session: state.state === 'ok' ? state.session : null, net });
        } catch (error) {
          log.error(`lume page attach failed: ${error?.name ?? 'error'}`);
          socket.close(1011, 'unavailable');
        }
      });
      return true;
    }
    return false;
  };

  return {
    handle,
    upgrade,
    hub,
    db,
    close() {
      hub.close();
      keyRing.close();
      for (const socket of [...appSockets.clients, ...pageSockets.clients]) socket.terminate();
      db.close();
    },
  };
}
