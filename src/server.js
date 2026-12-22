// The server: signs people in to Kick with the secret the app cannot hold, receives Kick's
// webhooks, and passes everything on to each user's app over a WebSocket.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

import { isRewardId, KickError, newPkce, rewardChanges, safeName, toFrame } from './kick.js';
import { newToken } from './store.js';
import { cleanUsername } from './tiktok.js';

const MAX_BODY_BYTES = 1024 * 1024;
const LOGIN_TTL_MS = 10 * 60 * 1000;
/** The app collects its session straight after the browser comes back. */
const HANDOFF_TTL_MS = 2 * 60 * 1000;
/** Kick signs a time: an older message than this is a replay, not a late one. */
const WEBHOOK_MAX_AGE_MS = 10 * 60 * 1000;
const REMEMBER_WEBHOOKS = 5000;
const PING_MS = 30_000;
const MAX_MESSAGE_LETTERS = 500;
const MAX_TITLE_LETTERS = 140;
const MAX_CATEGORY_LETTERS = 100;
const MAX_TAGS = 10;
const MAX_TIMEOUT_MINUTES = 10080;
const MAX_TAG_LETTERS = 25;
/** Kick takes this many redemptions at once. */
const MAX_REDEMPTIONS = 25;
/** Sign-ins and TikTok connections allowed from one address, per minute. */
const RATE_PER_MINUTE = 20;
const TIKTOK_PER_ADDRESS = 3;

/** The app listens on this computer's own address, and nothing else may receive a session. */
export function isLoopback(url) {
  const found = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(url ?? '');
  return found !== null && Number(found[1]) <= 65535;
}

/** TikTok's desktop sign-in comes back to `/callback/` on a port of this computer. */
export function isTikTokRedirect(url) {
  const found = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/callback\/$/.exec(url ?? '');
  return found !== null && Number(found[1]) <= 65535;
}

/** RFC 7636's verifier: 43 to 128 unreserved letters. */
const isVerifier = (value) => /^[A-Za-z0-9._~-]{43,128}$/.test(value ?? '');

/** An app's own PKCE challenge for the relay's code: S256 of a verifier, in base64url. */
const isChallenge = (value) => /^[A-Za-z0-9_-]{43}$/.test(value ?? '');

/** Whether `verifier` is the one the app committed to with `challenge` when it started. */
function verifies(challenge, verifier) {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const computed = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

function reply(response, status, body) {
  const text = body === undefined ? '' : JSON.stringify(body);
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(text);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new KickError(413, 'too big'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

async function readJson(request) {
  try {
    return JSON.parse((await readBody(request)).toString('utf8'));
  } catch (error) {
    if (error instanceof KickError) throw error;
    throw new KickError(400, 'not json');
  }
}

const bearer = (request) => {
  const header = request.headers.authorization ?? '';
  return header.startsWith('Bearer ') ? header.slice(7) : null;
};

/** On Fly the real address comes in this header: the socket is its proxy. */
const addressOf = (request) =>
  request.headers['fly-client-ip'] ?? request.socket.remoteAddress ?? 'unknown';

export function createRelay({ publicUrl, store, kick, rooms, google = null, tiktokLogin = null, lume = null }) {
  const logins = new Map();
  const handoffs = new Map();
  const listeners = new Map();
  const seenWebhooks = new Set();
  const seenOrder = [];
  const attempts = new Map();
  const tiktokByAddress = new Map();
  const redirect = `${publicUrl}/kick/callback`;

  const limited = (request) => {
    const address = addressOf(request);
    const minute = Math.floor(Date.now() / 60_000);
    const entry = attempts.get(address);
    if (!entry || entry.minute !== minute) {
      // Only the current minute matters, so the old ones can all go.
      if (attempts.size > 10_000) attempts.clear();
      attempts.set(address, { minute, count: 1 });
      return false;
    }
    entry.count += 1;
    return entry.count > RATE_PER_MINUTE;
  };

  const sendTo = (userId, frame) => {
    const text = JSON.stringify({ platform: 'kick', ...frame });
    const group = listeners.get(userId) ?? new Set();
    for (const socket of group) socket.send(text);
    return group.size;
  };

  /** A token that works, refreshed once at a time per session: Kick's refresh tokens change. */
  const refreshing = new Map();
  const freshAccess = async (session) => {
    const tokens = store.tokensOf(session);
    if (!kick.needsRefresh(tokens)) return tokens.access;
    let pending = refreshing.get(session.hash);
    if (!pending) {
      pending = kick
        .refresh(tokens.refresh)
        .then((next) => {
          store.saveTokens(session.hash, next);
          return next.access;
        })
        .finally(() => refreshing.delete(session.hash));
      refreshing.set(session.hash, pending);
    }
    return pending;
  };

  const startLogin = (url, response, request) => {
    if (limited(request)) return reply(response, 429, { error: 'too many attempts' });
    const appReturn = url.searchParams.get('return');
    const appState = url.searchParams.get('state');
    if (!kick) return reply(response, 503, { error: 'kick is not set up' });
    // Optional for now: an app that sends one must prove it with the verifier when it claims,
    // so a code read from the browser's history or by another program is worth nothing.
    const appChallenge = url.searchParams.get('code_challenge');
    if (!isLoopback(appReturn) || !appState || appState.length > 512) {
      return reply(response, 400, { error: 'bad request' });
    }
    if (appChallenge !== null && !isChallenge(appChallenge)) {
      return reply(response, 400, { error: 'bad request' });
    }
    const now = Date.now();
    for (const [key, login] of logins) {
      if (now - login.at > LOGIN_TTL_MS) logins.delete(key);
    }
    const state = randomBytes(24).toString('base64url');
    const { verifier, challenge } = newPkce();
    logins.set(state, { appReturn, appState, appChallenge, verifier, at: now });
    response.writeHead(302, { Location: kick.authorizeUrl({ state, challenge, redirect }) });
    response.end();
  };

  const finishLogin = async (url, response) => {
    const state = url.searchParams.get('state');
    const login = logins.get(state);
    if (!login || Date.now() - login.at > LOGIN_TTL_MS) {
      return reply(response, 400, { error: 'this sign-in has expired, try again' });
    }
    logins.delete(state);
    const back = new URL(login.appReturn);
    back.searchParams.set('state', login.appState);
    const code = url.searchParams.get('code');
    if (!code) {
      back.searchParams.set('error', url.searchParams.get('error') ?? 'denied');
      response.writeHead(302, { Location: back.href });
      return response.end();
    }
    try {
      const tokens = await kick.exchange({ code, verifier: login.verifier, redirect });
      const { userId, name } = await kick.me(tokens.access);
      const subscriptionIds = await kick.subscribe(tokens.access);
      // A browser keeps addresses in its history, so this one holds only a code that works once
      // and for a moment. The session itself goes straight to the app.
      const handoff = newToken();
      const now = Date.now();
      for (const [key, entry] of handoffs) {
        if (now - entry.at > HANDOFF_TTL_MS) handoffs.delete(key);
      }
      handoffs.set(handoff, {
        userId,
        name,
        tokens,
        subscriptionIds,
        appChallenge: login.appChallenge,
        at: now,
      });
      back.searchParams.set('code', handoff);
    } catch (error) {
      // Our own message or a network failure's code: nothing from the request itself.
      const reason =
        error instanceof KickError ? error.message : (error.cause?.code ?? error.name);
      console.error(`sign-in failed: ${reason}`);
      back.searchParams.set('error', 'failed');
    }
    response.writeHead(302, { Location: back.href });
    response.end();
  };

  const claim = async (request, response) => {
    if (limited(request)) return reply(response, 429, { error: 'too many attempts' });
    const { code, code_verifier: verifier } = await readJson(request);
    const entry = typeof code === 'string' ? handoffs.get(code) : undefined;
    handoffs.delete(code);
    if (!entry || Date.now() - entry.at > HANDOFF_TTL_MS) {
      return reply(response, 400, { error: 'this sign-in has expired, try again' });
    }
    if (entry.appChallenge && !verifies(entry.appChallenge, verifier)) {
      return reply(response, 400, { error: 'this sign-in has expired, try again' });
    }
    const { at: _, appChallenge: __, ...account } = entry;
    reply(response, 200, { session: store.create(account), name: entry.name });
  };

  const receiveWebhook = async (request, response) => {
    const body = await readBody(request);
    const id = request.headers['kick-event-message-id'];
    const timestamp = request.headers['kick-event-message-timestamp'];
    const authentic = await kick.isAuthentic({
      id,
      timestamp,
      signature: request.headers['kick-event-signature'],
      body,
    });
    if (!authentic) return reply(response, 401, { error: 'bad signature' });
    if (Math.abs(Date.now() - Date.parse(timestamp)) > WEBHOOK_MAX_AGE_MS) {
      return reply(response, 400, { error: 'too old' });
    }
    // Kick may deliver the same message more than once.
    if (!seenWebhooks.has(id)) {
      seenWebhooks.add(id);
      seenOrder.push(id);
      if (seenOrder.length > REMEMBER_WEBHOOKS) seenWebhooks.delete(seenOrder.shift());
      const event = JSON.parse(body.toString('utf8'));
      const frame = toFrame(request.headers['kick-event-type'], id, event);
      const type = request.headers['kick-event-type'];
      const reached = frame ? sendTo(event.broadcaster?.user_id, frame) : 0;
      // Only the kind of event, to see what arrives. Chat would flood it, and says nothing new.
      if (type !== 'chat.message.sent') console.log(`webhook ${safeName(type)}: ${reached} app(s)`);
    }
    reply(response, 200, {});
  };

  /**
   * `as: "bot"` (apps from the EZ Stream bot on) posts as the app's bot account and, when Kick
   * refuses or drops that, as the person instead, so the message is never lost. Without `as` it is
   * the person, as older apps expect. `sent_as` says which one went out.
   */
  const sendChat = async (request, response, session) => {
    const { content, as } = await readJson(request);
    const text = String(content ?? '')
      .trim()
      .slice(0, MAX_MESSAGE_LETTERS);
    if (!text) return reply(response, 400, { error: 'nothing to send' });
    const access = await freshAccess(session);
    if (as === 'bot') {
      try {
        const sent = await kick.sendChat(access, session.userId, text, 'bot');
        if (sent.is_sent !== false) return reply(response, 200, { sent_as: 'bot' });
        console.error('kick bot message not sent: falling back to the account');
      } catch (error) {
        // Even a 401 is retried as the person: if the bot type alone is refused that way, signing
        // everyone out would be far worse. A sign-in that is really gone fails again just below.
        if (!(error instanceof KickError)) throw error;
        console.error(`kick bot message refused (${error.status}): falling back to the account`);
      }
    }
    await kick.sendChat(access, session.userId, text, 'user');
    reply(response, 200, { sent_as: 'user' });
  };

  const searchCategories = async (url, response, session) => {
    const query = (url.searchParams.get('q') ?? '').trim().slice(0, MAX_CATEGORY_LETTERS);
    if (!query) return reply(response, 200, { categories: [] });
    const found = await kick.searchCategories(await freshAccess(session), query);
    reply(response, 200, { categories: found.map((c) => c.name) });
  };

  /**
   * The live's title and category. Kick answers 401 or 403 to a sign-in from before this was asked
   * for. That session still works for everything else, so it answers 403: 401 here means the
   * session itself is gone, and the app would forget the sign-in.
   */
  const updateChannel = async (request, response, session) => {
    const { title, category, tags } = await readJson(request);
    const streamTitle = String(title ?? '')
      .trim()
      .slice(0, MAX_TITLE_LETTERS);
    const wanted = String(category ?? '')
      .trim()
      .slice(0, MAX_CATEGORY_LETTERS);
    const access = await freshAccess(session);
    try {
      const found = wanted
        ? (await kick.searchCategories(access, wanted)).find(
            (c) => c.name.toLowerCase() === wanted.toLowerCase(),
          )
        : null;
      const changes = {
        ...(streamTitle ? { stream_title: streamTitle } : {}),
        ...(found ? { category_id: found.id } : {}),
        ...(Array.isArray(tags)
          ? {
              custom_tags: tags
                .map((tag) => String(tag).trim().slice(0, MAX_TAG_LETTERS))
                .filter(Boolean)
                .slice(0, MAX_TAGS),
            }
          : {}),
      };
      if (Object.keys(changes).length > 0) await kick.updateChannel(access, changes);
      reply(response, 200, { category_found: !wanted || Boolean(found) });
    } catch (error) {
      if (error instanceof KickError && [401, 403].includes(error.status)) {
        return reply(response, 403, { error: 'sign in again to allow this' });
      }
      throw error;
    }
  };

  /**
   * The streamer's own stream key, for the app to keep in its vault. It passes through and is not
   * kept or logged. As with the channel's details, an older sign-in answers 403 and keeps its session.
   */
  const streamKey = async (response, session) => {
    response.setHeader('Cache-Control', 'no-store');
    try {
      const found = await kick.streamKey(await freshAccess(session), session.userId);
      if (!found) return reply(response, 403, { error: 'sign in again to allow this' });
      reply(response, 200, found);
    } catch (error) {
      if (error instanceof KickError && [401, 403].includes(error.status)) {
        return reply(response, 403, { error: 'sign in again to allow this' });
      }
      throw error;
    }
  };

  /**
   * What the streamer pressed in the review queue, on their own channel only. As with the channel's
   * details, a sign-in from before this permission answers 403 and keeps its session.
   */
  const moderate = async (request, response, session) => {
    const { action, user_id: userId, message_id: messageId, minutes } = await readJson(request);
    const user = Number(userId);
    const needsUser = ['timeout', 'ban', 'unban'].includes(action);
    if (needsUser && (!Number.isSafeInteger(user) || user < 1)) {
      return reply(response, 400, { error: 'no such user' });
    }
    if (needsUser && user === session.userId) {
      return reply(response, 400, { error: 'that is you' });
    }
    if (action === 'delete' && !messageId) return reply(response, 400, { error: 'no message' });
    const access = await freshAccess(session);
    try {
      if (action === 'delete') await kick.deleteMessage(access, String(messageId));
      else if (action === 'ban') await kick.ban(access, session.userId, user);
      else if (action === 'unban') await kick.unban(access, session.userId, user);
      else if (action === 'timeout') {
        const length = Math.min(Math.max(Math.round(Number(minutes)) || 1, 1), MAX_TIMEOUT_MINUTES);
        await kick.ban(access, session.userId, user, length);
      } else return reply(response, 400, { error: 'unknown action' });
      reply(response, 200, {});
    } catch (error) {
      if (error instanceof KickError && [401, 403].includes(error.status)) {
        return reply(response, 403, { error: 'sign in again to allow this' });
      }
      throw error;
    }
  };

  /**
   * The channel's rewards: listed, made, changed and removed from the app. As with the channel's
   * details, a sign-in from before this permission answers 403 and keeps its session. Changing a
   * reward made elsewhere answers 409: Kick lets only the app that made it touch it.
   */
  const rewards = async (request, response, session, route, id) => {
    const access = await freshAccess(session);
    try {
      if (route === 'GET /kick/rewards') {
        return reply(response, 200, { rewards: await kick.rewards(access) });
      }
      if (route === 'POST /kick/rewards/redemptions') {
        const { accept, ids } = await readJson(request);
        const valid = Array.isArray(ids) ? [...new Set(ids.filter(isRewardId))] : [];
        if (typeof accept !== 'boolean' || valid.length === 0 || valid.length > MAX_REDEMPTIONS) {
          return reply(response, 400, { error: 'bad request' });
        }
        return reply(response, 200, { failed: await kick.resolveRedemptions(access, accept, valid) });
      }
      if (route === 'POST /kick/rewards') {
        const changes = rewardChanges(await readJson(request), { creating: true });
        if (!changes) return reply(response, 400, { error: 'a reward needs a title and a cost' });
        return reply(response, 200, { reward: await kick.createReward(access, changes) });
      }
      if (route === 'PATCH /kick/rewards/:id') {
        const changes = rewardChanges(await readJson(request), { creating: false });
        if (!changes) return reply(response, 400, { error: 'nothing to change' });
        return reply(response, 200, { reward: await kick.updateReward(access, id, changes) });
      }
      await kick.deleteReward(access, id);
      reply(response, 200, {});
    } catch (error) {
      if (!(error instanceof KickError)) throw error;
      const byId = route.endsWith(':id');
      if (byId && error.status === 403) return reply(response, 409, { error: 'not made here' });
      if (byId && error.status === 404) return reply(response, 404, { error: 'not found' });
      if ([401, 403].includes(error.status)) {
        return reply(response, 403, { error: 'sign in again to allow this' });
      }
      // A title already used, or 50 rewards already: Kick's name for it, nothing more.
      if (error.status === 400) return reply(response, 400, { error: 'refused' });
      throw error;
    }
  };

  /** The one step of Google's sign-in that needs the secret. What passes through is not kept. */
  const googleToken = async (request, response, route) => {
    if (limited(request)) return reply(response, 429, { error: 'too many attempts' });
    const body = (await readJson(request)) ?? {};
    const text = (value) => typeof value === 'string' && value.length > 0;
    // The app may name the client it signed in with; a refresh must use that same client.
    const client = typeof google.for === 'function' ? google.for(body.client_id) : google;
    let answer;
    if (route === 'POST /google/refresh') {
      if (!text(body.refresh_token)) return reply(response, 400, { error: 'bad request' });
      answer = await client.refresh(body.refresh_token);
    } else {
      if (!text(body.code) || !text(body.code_verifier) || !isLoopback(body.redirect_uri)) {
        return reply(response, 400, { error: 'bad request' });
      }
      answer = await client.exchange({
        code: body.code,
        verifier: body.code_verifier,
        redirect: body.redirect_uri,
      });
    }
    reply(response, answer.status, answer.body);
  };

  /** The steps of TikTok's sign-in that need the secret. What passes through is not kept. */
  const tiktokToken = async (request, response, route) => {
    if (limited(request)) return reply(response, 429, { error: 'too many attempts' });
    const body = (await readJson(request)) ?? {};
    const text = (value) => typeof value === 'string' && value.length > 0 && value.length <= 4096;
    // The app names the client key it signed in with; a refresh must use that same client.
    const client = tiktokLogin.for(body.client_key);
    let answer;
    if (route === 'POST /tiktok/refresh') {
      if (!text(body.refresh_token)) return reply(response, 400, { error: 'bad request' });
      answer = await client.refresh(body.refresh_token);
    } else if (route === 'POST /tiktok/revoke') {
      if (!text(body.token)) return reply(response, 400, { error: 'bad request' });
      answer = await client.revoke(body.token);
    } else {
      if (!text(body.code) || !isVerifier(body.code_verifier) || !isTikTokRedirect(body.redirect_uri)) {
        return reply(response, 400, { error: 'bad request' });
      }
      answer = await client.exchange({
        code: body.code,
        verifier: body.code_verifier,
        redirect: body.redirect_uri,
      });
    }
    reply(response, answer.status, answer.body);
  };

  /** Signing out: this app forgets it, and Kick stops sending when no other app needs it. */
  const signOut = async (response, session) => {
    if (store.othersOf(session.userId, session.hash) === 0) {
      await kick
        .unsubscribe(await freshAccess(session), session.subscriptionIds ?? [])
        .catch(() => {});
    }
    store.remove(session.hash);
    for (const socket of listeners.get(session.userId) ?? []) {
      if (socket.sessionHash === session.hash) socket.close(4401, 'signed out');
    }
    reply(response, 200, {});
  };

  const handle = async (request, response) => {
    const url = new URL(request.url, publicUrl);
    const route = `${request.method} ${url.pathname}`;
    if (route === 'GET /health') {
      return reply(response, 200, {
        ok: true,
        tiktok: Boolean(rooms),
        kick: Boolean(kick),
        google: Boolean(google),
        tiktokLogin: Boolean(tiktokLogin),
        lume: Boolean(lume),
      });
    }
    // "Meu Lume" viewer pages: their own routes, CORS and cookies (src/lume/http.js).
    if (url.pathname.startsWith('/lume/v1/')) {
      if (!lume) return reply(response, 503, { error: 'lume is not set up' });
      return await lume.handle(request, response, url);
    }
    if (['POST /tiktok/token', 'POST /tiktok/refresh', 'POST /tiktok/revoke'].includes(route)) {
      if (!tiktokLogin) return reply(response, 503, { error: 'tiktok sign-in is not set up' });
      return await tiktokToken(request, response, route);
    }
    if (route === 'POST /google/token' || route === 'POST /google/refresh') {
      if (!google) return reply(response, 503, { error: 'google is not set up' });
      return await googleToken(request, response, route);
    }
    if (route === 'GET /kick/login') return startLogin(url, response, request);
    if (!kick && url.pathname.startsWith('/kick')) {
      return reply(response, 503, { error: 'kick is not set up' });
    }
    if (route === 'GET /kick/callback') return await finishLogin(url, response);
    if (route === 'POST /kick/webhook') return await receiveWebhook(request, response);
    if (route === 'POST /kick/claim') return await claim(request, response);
    const token = bearer(request);
    const session = token && store.find(token);
    const rewardId = url.pathname.match(/^\/kick\/rewards\/([^/]+)$/)?.[1];
    if (rewardId && rewardId !== 'redemptions' && ['PATCH', 'DELETE'].includes(request.method)) {
      if (!session) return reply(response, 401, { error: 'sign in again' });
      if (!isRewardId(rewardId)) return reply(response, 404, { error: 'not found' });
      return await rewards(request, response, session, `${request.method} /kick/rewards/:id`, rewardId);
    }
    const rewardRoutes = ['GET /kick/rewards', 'POST /kick/rewards', 'POST /kick/rewards/redemptions'];
    if (rewardRoutes.includes(route)) {
      if (!session) return reply(response, 401, { error: 'sign in again' });
      return await rewards(request, response, session, route);
    }
    const needsSession = [
      'POST /kick/chat',
      'DELETE /kick/session',
      'GET /kick/categories',
      'PATCH /kick/channel',
      'GET /kick/channel',
      'GET /kick/stream-key',
      'POST /kick/moderation',
    ];
    if (needsSession.includes(route)) {
      if (!session) return reply(response, 401, { error: 'sign in again' });
      if (route === 'POST /kick/chat') return await sendChat(request, response, session);
      if (route === 'GET /kick/categories') return await searchCategories(url, response, session);
      if (route === 'PATCH /kick/channel') return await updateChannel(request, response, session);
      if (route === 'POST /kick/moderation') return await moderate(request, response, session);
      if (route === 'GET /kick/stream-key') return await streamKey(response, session);
      if (route === 'GET /kick/channel') {
        return reply(response, 200, await kick.channel(session.userId));
      }
      return await signOut(response, session);
    }
    reply(response, 404, { error: 'not found' });
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      // Only the kind of failure: bodies and tokens stay out of the log.
      const status = error instanceof KickError ? error.status : 500;
      console.error(`request failed: ${request.method} ${request.url.split('?')[0]} ${status}`);
      if (!response.headersSent) {
        // What the caller got wrong or must act on keeps its status; the rest is on our side.
        reply(response, status < 500 ? status : 502, { error: 'failed' });
      } else {
        response.end();
      }
    });
  });

  const sockets = new WebSocketServer({ noServer: true });
  const keepAlive = setInterval(() => {
    for (const socket of sockets.clients) {
      if (socket.alive === false) {
        socket.terminate();
        continue;
      }
      socket.alive = false;
      socket.ping();
      socket.send(JSON.stringify({ kind: 'ping' }));
    }
  }, PING_MS);
  keepAlive.unref();

  sockets.on('connection', (socket) => {
    socket.alive = true;
    socket.on('pong', () => {
      socket.alive = true;
    });
    socket.on('error', () => socket.terminate());
  });

  const refuse = (socket, status) => {
    socket.write(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };

  server.on('upgrade', (request, raw, head) => {
    const url = new URL(request.url, publicUrl);
    if (lume && lume.upgrade(request, raw, head, url)) return;
    if (url.pathname === '/kick/stream') {
      const token = bearer(request);
      const session = token && store.find(token);
      if (!session) return refuse(raw, 401);
      sockets.handleUpgrade(request, raw, head, (socket) => {
        socket.sessionHash = session.hash;
        const group = listeners.get(session.userId) ?? new Set();
        group.add(socket);
        listeners.set(session.userId, group);
        socket.on('close', () => {
          group.delete(socket);
          if (group.size === 0) listeners.delete(session.userId);
        });
        sockets.emit('connection', socket, request);
        socket.send(JSON.stringify({ kind: 'status', live: true }));
      });
      return;
    }
    if (url.pathname === '/tiktok/stream') {
      if (!rooms) return refuse(raw, 503);
      const username = cleanUsername(url.searchParams.get('username'));
      const address = addressOf(request);
      const held = tiktokByAddress.get(address) ?? 0;
      if (!username) return refuse(raw, 400);
      if (held >= TIKTOK_PER_ADDRESS || limited(request)) return refuse(raw, 429);
      sockets.handleUpgrade(request, raw, head, (socket) => {
        const leave = rooms.join(username, (frame) => {
          if (socket.readyState === socket.OPEN) {
            socket.send(JSON.stringify({ platform: 'tiktok', ...frame }));
          }
        });
        if (!leave) {
          socket.close(4503, 'full');
          return;
        }
        tiktokByAddress.set(address, held + 1);
        socket.on('close', () => {
          leave();
          const now = (tiktokByAddress.get(address) ?? 1) - 1;
          if (now <= 0) tiktokByAddress.delete(address);
          else tiktokByAddress.set(address, now);
        });
        sockets.emit('connection', socket, request);
      });
      return;
    }
    refuse(raw, 404);
  });

  return {
    server,
    close() {
      clearInterval(keepAlive);
      rooms?.closeAll();
      lume?.close();
      for (const socket of sockets.clients) socket.terminate();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
