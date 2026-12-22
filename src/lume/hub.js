// The "Meu Lume" hub: each streamer app's socket, each open viewer page, unlock codes, browser
// sessions, and page actions waiting for the app's answer (design §4, §5, §7, §9).
// Everything here lives in memory except what LumeDb keeps.
import {
  hashToken,
  isChannelKey,
  isHeroId,
  isPlatform,
  isUserId,
  newActionId,
  newPendingId,
  newSessionToken,
  slugOf,
  viewerKey,
} from './ids.js';

// ---------------------------------------------------------------------------------------------
// Where an unlock may act. The ONE place to change the unlock scope.
//   'channel': a browser unlocked with `!painel <código>` acts only in the channel(s) where a code
//              was typed. Unlocking again in another channel adds that channel to the same browser
//              session (owner decision pending; closes design §15's "modified app" risk).
//   'all':     one unlock acts in every channel of that viewer (design §1 decision 3).
export const UNLOCK_SCOPE = 'channel';
/** Whether `session` may act on a hero of `channel`. */
export const sessionMayAct = (session, channel) =>
  UNLOCK_SCOPE === 'all' || session.channels.includes(channel);
// ---------------------------------------------------------------------------------------------

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const LIMITS = {
  /** A hero is kept under 30 KB by the app (compact 1/2) and may grow to ~32 KB: room for that plus the envelope. */
  maxFrameBytes: 34 * 1024,
  appFramesPerSecond: 10,
  appFrameBurst: 50,
  /** Frames dropped within 10 s before the app is closed with 4429. */
  appFloodDrops: 200,
  claimFailsPerMinute: 10,
  claimsPerHour: 120,
  actionsPerSessionSecond: 1,
  actionsPerHeroMinute: 20,
  actionsPerChannelSecond: 10,
  sessionsPerAccount: 3,
  forgeWaitMs: 10 * MINUTE,
  unlockTtlMs: 5 * MINUTE,
  appSilenceMs: 70 * SECOND,
  pingMs: 30 * SECOND,
  pageSocketsPerIp: 10,
  pageSocketsTotal: 3000,
  maxChannelsOnPage: 20,
  sessionIdleMs: 90 * DAY,
};

/** Every refusal the page can get, with its HTTP status and both languages (design §5.4). */
export const ERRORS = {
  bad_request: [400, 'Pedido inválido.', 'Invalid request.'],
  not_signed_in: [401, 'Desbloqueie para mexer no seu Lume.', 'Unlock to manage your Lume.'],
  session_revoked: [
    401,
    'Este navegador foi desligado. Desbloqueie de novo para mexer.',
    'This browser was signed out. Unlock again to make changes.',
  ],
  not_owner: [403, 'Este Lume não é seu.', "This Lume isn't yours."],
  banned: [403, 'Você não participa do jogo neste canal.', "You don't take part in the game on this channel."],
  // Relay deviation (per-channel unlock): the session was unlocked in another channel only.
  not_unlocked_here: [
    403,
    'Este navegador foi desbloqueado em outro canal. Para mexer neste, desbloqueie de novo e digite {prefix}painel com o código no chat deste canal.',
    "This browser was unlocked on another channel. To make changes here, unlock again and type {prefix}panel with the code in this channel's chat.",
  ],
  too_new: [
    403,
    'Navegador novo: forjar e desfazer liberam em {min} min.',
    'New browser: forging and recycling unlock in {min} min.',
  ],
  rate_limited: [429, 'Calma! Espere {s} s.', 'Easy! Wait {s} s.'],
  not_found: [404, 'Não encontrado.', 'Not found.'],
  channel_offline: [200, 'O jogo está fora do ar. Nada foi feito.', 'The game is offline. Nothing was done.'],
  old_app: [200, 'Este canal ainda não tem o painel.', "This channel doesn't have the panel yet."],
  panel_off: [200, 'O painel está desligado neste canal.', 'The panel is off on this channel.'],
  game_off: [200, 'O jogo está desligado neste canal.', 'The game is off on this channel.'],
  live_closed: [200, 'A live não está aberta no momento.', "The live isn't open right now."],
  no_answer: [
    200,
    'Sem resposta do jogo. Confira em instantes antes de tentar de novo.',
    'No answer from the game. Check again in a moment before retrying.',
  ],
  not_in_battle: [
    200,
    'Seu Lume não está na batalha. Digite {prefix}jogar no chat.',
    "Your Lume isn't in the battle. Type {prefix}play in the chat.",
  ],
  changed: [200, 'Seu herói mudou: nada foi feito. Peça de novo.', 'Your hero changed: nothing was done. Ask again.'],
  quote_expired: [200, 'Cotação expirou, peça de novo.', 'Quote expired, ask again.'],
  confirm_text: [200, 'Escreva DESFAZER para confirmar.', 'Type RECYCLE to confirm.'],
  rule: [200, '', ''],
};

export const httpStatusOf = (code) => ERRORS[code]?.[0] ?? 200;

/** `{ok:false, code, text_pt, text_en, retry_after_ms?}` with `{s}`, `{min}`, `{prefix}` filled. */
export function refusal(code, { retryAfterMs = null, prefix = '!' } = {}) {
  const [, pt, en] = ERRORS[code] ?? ERRORS.bad_request;
  const fill = (text) =>
    text
      .replaceAll('{s}', String(Math.max(1, Math.ceil((retryAfterMs ?? 0) / SECOND))))
      .replaceAll('{min}', String(Math.max(1, Math.ceil((retryAfterMs ?? 0) / MINUTE))))
      .replaceAll('{prefix}', prefix);
  return {
    ok: false,
    code,
    text_pt: fill(pt),
    text_en: fill(en),
    ...(retryAfterMs != null ? { retry_after_ms: Math.max(0, Math.ceil(retryAfterMs)) } : {}),
  };
}

/** Fixed-window counters keyed by anything. */
export class Windows {
  #entries = new Map();
  #now;
  constructor(now) {
    this.#now = now;
  }
  #entry(key, windowMs) {
    const now = this.#now();
    let entry = this.#entries.get(key);
    if (!entry || now >= entry.until) {
      entry = { until: now + windowMs, count: 0 };
      this.#entries.set(key, entry);
    }
    return entry;
  }
  /** 0 when under `limit` (and counts it), else how long until the window ends. */
  hit(key, limit, windowMs) {
    const entry = this.#entry(key, windowMs);
    if (entry.count >= limit) return entry.until - this.#now();
    entry.count += 1;
    return 0;
  }
  /** Like hit, without counting. */
  check(key, limit, windowMs) {
    const entry = this.#entry(key, windowMs);
    return entry.count >= limit ? entry.until - this.#now() : 0;
  }
  add(key, windowMs) {
    this.#entry(key, windowMs).count += 1;
  }
  sweep() {
    const now = this.#now();
    for (const [key, entry] of this.#entries) if (now >= entry.until) this.#entries.delete(key);
  }
}

const same = (a, b) => a.platform === b.platform && a.user_id === b.user_id;
const isInt = (v, min = 0) => Number.isSafeInteger(v) && v >= min;
const isText = (v, max) => typeof v === 'string' && v.length <= max;

/** What pages see of a channel's status: no `kind`, no `english`. */
const publicStatus = (status) => {
  if (!status) return null;
  const { kind: _, english: __, ...rest } = status;
  return rest;
};

/** The accounts list of a frame: 1..8 valid (platform, user_id). */
function accountsList(value, { min = 1, max = 8 } = {}) {
  if (!Array.isArray(value) || value.length < min || value.length > max) return null;
  const out = [];
  for (const a of value) {
    if (!a || !isPlatform(a.platform) || !isUserId(a.user_id)) return null;
    if (!out.some((b) => same(a, b))) out.push({ platform: a.platform, user_id: a.user_id });
  }
  return out;
}

// ---- Page action validation (design §5.1) ----

const ATTRS = ['for', 'vit', 'def', 'agi', 'sorte', 'sab'];
const SLOTS = ['weapon', 'helm', 'armour', 'charm', 'seal'];
const CLASSES = ['samurai', 'ninja', 'suzunari'];
const AFFIXES = ['for', 'vit', 'def', 'agi', 'sorte', 'sab', 'chefe', 'assinatura', 'recarga', 'cura', 'essencia'];
const RARITY = /^[a-z_]{1,24}$/;
const isFp = (v) => typeof v === 'string' && /^[0-9a-f]{16}$/.test(v);
const isBag = (v) => isInt(v, 1) && v <= 10_000;
const isBagRef = (v) => v && typeof v === 'object' && isBag(v.bag) && isFp(v.fp);
const isTarget = (v) => isBagRef(v) || (v && typeof v === 'object' && SLOTS.includes(v.worn) && isFp(v.fp));

function isForgeAsk(ask) {
  if (!ask || typeof ask !== 'object') return false;
  switch (ask.mode) {
    case 'piece':
      return (
        SLOTS.includes(ask.slot) &&
        typeof ask.base === 'string' &&
        /^[a-z0-9_]{1,48}$/.test(ask.base) &&
        (ask.rarity === undefined || RARITY.test(ask.rarity)) &&
        (ask.first === undefined || AFFIXES.includes(ask.first))
      );
    case 'recycle':
      return isBag(ask.bag) && isFp(ask.fp);
    case 'refine':
      return isTarget(ask.target);
    case 'inherit':
      return isBagRef(ask.from) && isTarget(ask.into);
    case 'reroll':
      return isTarget(ask.target) && isInt(ask.index, 1) && ask.index <= 16 && AFFIXES.includes(ask.to);
    default:
      return false;
  }
}

export function isAction(action) {
  if (!action || typeof action !== 'object') return false;
  switch (action.type) {
    case 'up': {
      const buy = action.buy;
      if (!Array.isArray(buy) || buy.length < 1 || buy.length > 6) return false;
      const seen = new Set();
      for (const b of buy) {
        if (!b || !ATTRS.includes(b.attr) || seen.has(b.attr) || !isInt(b.qty, 1) || b.qty > 100) return false;
        seen.add(b.attr);
      }
      return true;
    }
    case 'equip':
      return isBag(action.bag) && isFp(action.fp);
    case 'class':
      return CLASSES.includes(action.class);
    case 'forge_quote':
      return isForgeAsk(action.ask);
    case 'forge_confirm':
      return (
        typeof action.quote_id === 'string' &&
        /^[A-Za-z0-9_-]{1,64}$/.test(action.quote_id) &&
        (action.typed === undefined || isText(action.typed, 32))
      );
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------------------------

export class Hub {
  #db;
  #keys;
  #env;
  #now;
  #log;
  #actionTimeoutMs;
  /** channel → {socket, sub, expMs, status, tokens, tokensAt, drops, dropsSince, lastSeen, watchKey} */
  #apps = new Map();
  /** viewerKey → {platform, user_id, sockets: Set, heroes: [{channel, hero_id}]} */
  #pages = new Map();
  #pagesPerIp = new Map();
  #pageCount = 0;
  /** action id → {channel, resolve, timer} */
  #waiting = new Map();
  /** pending id → {code, ua, created, expires, browserHash, done: null | {token, hash}} */
  #unlocks = new Map();
  #codes = new Map();
  windows;
  #timers = [];
  /** After close() the database is gone: late socket events do nothing. */
  #closed = false;

  constructor({ db, keys, env = 'prod', now = Date.now, actionTimeoutMs = 8000, log = console }) {
    this.#db = db;
    this.#keys = keys;
    this.#env = env;
    this.#now = now;
    this.#log = log;
    this.#actionTimeoutMs = actionTimeoutMs;
    this.windows = new Windows(now);
    const every = (ms, work) => {
      const timer = setInterval(work, ms);
      timer.unref();
      this.#timers.push(timer);
    };
    every(LIMITS.pingMs, () => this.tick());
    every(HOUR, () => this.sweep());
    this.sweep();
  }

  get db() {
    return this.#db;
  }

  close() {
    this.#closed = true;
    for (const timer of this.#timers) clearInterval(timer);
    for (const { timer, resolve } of this.#waiting.values()) {
      clearTimeout(timer);
      resolve(null);
    }
    this.#waiting.clear();
    for (const app of this.#apps.values()) app.socket.terminate();
    for (const entry of this.#pages.values()) for (const s of entry.sockets) s.terminate();
  }

  /** Pings, dead apps, expired tokens, old unlock codes and counters (every 30 s). */
  tick() {
    const now = this.#now();
    for (const [channel, app] of this.#apps) {
      if (now > app.expMs + 60 * SECOND) {
        app.socket.close(4401, 'token expired');
        continue;
      }
      if (now - app.lastSeen > LIMITS.appSilenceMs) {
        app.socket.terminate();
        this.#appGone(channel, app);
        continue;
      }
      this.#sendApp(app, { kind: 'ping' });
    }
    for (const entry of this.#pages.values()) {
      for (const socket of entry.sockets) {
        // A page that missed the last ping is gone (phone asleep, network lost).
        if (socket.lume.alive === false) {
          socket.terminate();
          continue;
        }
        socket.lume.alive = false;
        socket.ping();
        this.#sendPage(socket, { kind: 'ping' });
      }
    }
    for (const [id, pending] of this.#unlocks) {
      // Kept a little past expiry so a last poll still reads "expired".
      if (now > pending.expires + MINUTE) {
        this.#unlocks.delete(id);
        if (this.#codes.get(pending.code) === id) this.#codes.delete(pending.code);
      }
    }
    this.windows.sweep();
  }

  /** Retention (hourly and at boot): design §10.1. */
  sweep() {
    const gone = this.#db.sweep(this.#now());
    for (const { channel, hero_id: heroId, accounts } of gone.heroes) {
      this.#tellGone(channel, heroId, accounts);
    }
    for (const hash of gone.sessions) this.#tellRevoked(hash);
  }

  // =========================================================================================
  // App sockets
  // =========================================================================================

  async verifyToken(token) {
    return this.#keys.verify(token, this.#env);
  }

  /** A verified app socket. The newest connection of a channel wins (4409 to the older one). */
  attachApp(socket, { channel, sub, expMs }) {
    const now = this.#now();
    const older = this.#apps.get(channel);
    const app = {
      socket,
      channel,
      sub,
      expMs,
      status: older?.status ?? null,
      tokens: LIMITS.appFrameBurst,
      tokensAt: now,
      drops: 0,
      dropsSince: now,
      lastSeen: now,
      watchKey: null,
    };
    this.#apps.set(channel, app);
    if (older) older.socket.close(4409, 'replaced');
    if (!this.#db.channel(channel)) this.#db.saveChannel(channel, null, now);
    else this.#db.touchChannel(channel, now);
    socket.on('message', (data, isBinary) => this.#fromApp(app, data, isBinary));
    socket.on('close', () => this.#appGone(channel, app));
    socket.on('error', () => socket.terminate());
    this.#sendApp(app, {
      kind: 'hello',
      proto: 1,
      channel,
      stored_heroes: this.#db.storedHeroes(channel),
      server_ms: now,
    });
    this.#recomputeWatch([channel]);
  }

  #appGone(channel, app) {
    if (this.#closed || this.#apps.get(channel) !== app) return;
    this.#apps.delete(channel);
    const now = this.#now();
    this.#db.touchChannel(channel, now);
    for (const [id, waiting] of this.#waiting) {
      if (waiting.channel !== channel) continue;
      clearTimeout(waiting.timer);
      this.#waiting.delete(id);
      waiting.resolve(null);
    }
    this.#toChannelPages(channel, {
      kind: 'channel',
      channel,
      online: false,
      status: publicStatus(app.status ?? this.#db.channel(channel)?.status),
      seen_ms: now,
    });
  }

  #sendApp(app, frame) {
    if (app.socket.readyState === 1) app.socket.send(JSON.stringify(frame));
  }

  /** Token bucket: 10 frames/s, burst 50. */
  #allowFrame(app) {
    const now = this.#now();
    app.tokens = Math.min(
      LIMITS.appFrameBurst,
      app.tokens + ((now - app.tokensAt) / SECOND) * LIMITS.appFramesPerSecond,
    );
    app.tokensAt = now;
    if (app.tokens >= 1) {
      app.tokens -= 1;
      return true;
    }
    if (now - app.dropsSince > 10 * SECOND) {
      app.drops = 0;
      app.dropsSince = now;
    }
    app.drops += 1;
    if (app.drops > LIMITS.appFloodDrops) app.socket.close(4429, 'flooding');
    return false;
  }

  #fromApp(app, data, isBinary) {
    if (this.#closed) return;
    app.lastSeen = this.#now();
    if (this.#apps.get(app.channel) !== app) return;
    if (data.length > LIMITS.maxFrameBytes) {
      return this.#sendApp(app, { kind: 'error', code: 'too_big' });
    }
    let frame;
    try {
      frame = JSON.parse(isBinary ? Buffer.from(data).toString('utf8') : data.toString());
    } catch {
      return this.#sendApp(app, { kind: 'error', code: 'bad_frame' });
    }
    if (!frame || typeof frame !== 'object' || typeof frame.kind !== 'string') {
      return this.#sendApp(app, { kind: 'error', code: 'bad_frame' });
    }
    if (frame.kind === 'ping') return;
    // Answers and safety frames are never dropped by the flood limit.
    const exempt = ['auth', 'action_result', 'revoke'].includes(frame.kind);
    if (!exempt && !this.#allowFrame(app)) {
      return this.#sendApp(app, { kind: 'error', code: 'rate_limited', about: frame.kind.slice(0, 32) });
    }
    const bad = () => this.#sendApp(app, { kind: 'error', code: 'bad_frame', about: frame.kind.slice(0, 32) });
    switch (frame.kind) {
      case 'auth':
        return void this.#onAuth(app, frame);
      case 'channel':
        return this.#onChannel(app, frame) || bad();
      case 'hero':
        return this.#onHero(app, frame.hero) || bad();
      case 'hero_gone':
        return this.#onHeroGone(app, frame) || bad();
      case 'season':
        return this.#onSeason(app, frame) || bad();
      case 'claim':
        return this.#onClaim(app, frame) || bad();
      case 'revoke':
        return this.#onRevoke(app, frame) || bad();
      case 'sessions_query':
        return this.#onSessionsQuery(app, frame) || bad();
      case 'action_result':
        return this.#onActionResult(app, frame) || bad();
      default:
        // Unknown kinds are ignored (design §4).
        return undefined;
    }
  }

  async #onAuth(app, frame) {
    try {
      const claims = await this.verifyToken(frame.token);
      if (claims.sub !== app.sub) throw new Error('other account');
      app.expMs = Math.max(app.expMs, claims.expMs);
      this.#sendApp(app, { kind: 'auth_ok', exp_ms: claims.expMs });
    } catch {
      if (this.#now() > app.expMs + 60 * SECOND) app.socket.close(4401, 'token invalid');
      else this.#sendApp(app, { kind: 'error', code: 'bad_frame', about: 'auth' });
    }
  }

  #onChannel(app, frame) {
    if (!isInt(frame.proto, 0)) return false;
    const { kind: _, ...status } = frame;
    app.status = status;
    const now = this.#now();
    this.#db.saveChannel(app.channel, status, now);
    this.#toChannelPages(app.channel, {
      kind: 'channel',
      channel: app.channel,
      online: true,
      status: publicStatus(status),
      seen_ms: now,
    });
    return true;
  }

  #onHero(app, hero) {
    if (!hero || typeof hero !== 'object' || !isHeroId(hero.hero_id)) return false;
    if (!isInt(hero.season) || !isInt(hero.rev)) return false;
    const accounts = accountsList(hero.accounts);
    if (!accounts) return false;
    const channel = app.channel;
    const stored = this.#db.hero(channel, hero.hero_id);
    // Strictly increasing per hero: an older snapshot arriving late is ignored.
    if (stored && !stored.banned && hero.rev < stored.rev) return true;
    const now = this.#now();
    const { before, evicted } = this.#db.putHero(channel, hero, now);
    const lost = before.filter((a) => !accounts.some((b) => same(a, b)));
    for (const account of lost) this.#toViewer(account, { kind: 'hero_gone', channel, hero_id: hero.hero_id });
    const frame = { kind: 'hero', channel, hero, updated_ms: now };
    for (const account of accounts) {
      const entry = this.#pages.get(viewerKey(account.platform, account.user_id));
      if (!entry) continue;
      for (const socket of entry.sockets) {
        if (this.#canSee(socket, accounts)) this.#sendPage(socket, frame);
      }
    }
    for (const gone of evicted) this.#tellGone(channel, gone.hero_id, gone.accounts);
    const changed = lost.length > 0 || accounts.some((a) => !before.some((b) => same(a, b)));
    if (changed || evicted.length) this.#refreshViewers([...before, ...accounts], [channel]);
    return true;
  }

  #onHeroGone(app, frame) {
    if (!isHeroId(frame.hero_id) || !['banned', 'deleted'].includes(frame.reason)) return false;
    const channel = app.channel;
    if (frame.reason === 'banned') {
      const accounts = this.#db.tombstone(channel, frame.hero_id, this.#now());
      this.#tellGone(channel, frame.hero_id, accounts, { refreshOwners: true });
    } else {
      const accounts = this.#db.deleteHero(channel, frame.hero_id);
      this.#tellGone(channel, frame.hero_id, accounts);
    }
    return true;
  }

  #onSeason(app, frame) {
    if (!isInt(frame.season)) return false;
    for (const { hero_id: heroId, accounts } of this.#db.deleteSeasonsBefore(app.channel, frame.season)) {
      this.#tellGone(app.channel, heroId, accounts);
    }
    return true;
  }

  #onClaim(app, frame) {
    const { req, code, platform, user_id: userId, name } = frame;
    if (!isText(req, 64) || typeof code !== 'string' || !isPlatform(platform) || !isUserId(userId)) return false;
    const answer = (ok, failure) =>
      this.#sendApp(app, { kind: 'claim_result', req, ok, ...(failure ? { code: failure } : {}) });
    const failKey = `claimfail:${app.channel}`;
    if (
      this.windows.check(failKey, LIMITS.claimFailsPerMinute, MINUTE) > 0 ||
      this.windows.hit(`claims:${app.channel}`, LIMITS.claimsPerHour, HOUR) > 0
    ) {
      answer(false, 'rate_limited');
      return true;
    }
    const now = this.#now();
    const id = /^\d{6}$/.test(code) ? this.#codes.get(code) : undefined;
    const pending = id && this.#unlocks.get(id);
    if (!pending || pending.done || now > pending.expires) {
      this.windows.add(failKey, MINUTE);
      answer(false, 'bad_code');
      return true;
    }
    this.#codes.delete(code);
    const account = { platform, user_id: userId };
    const cleanName = typeof name === 'string' ? name.slice(0, 60) : '';
    const browser = pending.browserHash ? this.#db.session(pending.browserHash) : null;
    if (browser && same(browser, account)) {
      // The same browser, same account, unlocked in one more channel.
      this.#db.addSessionChannel(browser.hash, app.channel);
      if (cleanName) this.#db.renameSession(browser.hash, cleanName);
      pending.done = { token: null, hash: browser.hash };
    } else {
      // A browser that switches account drops the one it had: its cookie is replaced.
      if (browser) this.#revoke([browser.hash]);
      const token = newSessionToken();
      const hash = hashToken(token);
      this.#db.createSession({
        hash,
        sid: hash.slice(0, 12),
        platform,
        user_id: userId,
        name: cleanName,
        ua: pending.ua,
        claimed_channel: app.channel,
        created_ms: now,
        used_ms: now,
      });
      pending.done = { token, hash };
      // At most 3 per account: sessionsOf is newest use first, so the least recently used go.
      const others = this.#db.sessionsOf(platform, userId).filter((s) => s.hash !== hash);
      this.#revoke(others.slice(LIMITS.sessionsPerAccount - 1).map((s) => s.hash));
    }
    answer(true);
    return true;
  }

  #onRevoke(app, frame) {
    const accounts = accountsList(frame.accounts);
    if (!isText(frame.req, 64) || !accounts) return false;
    const hashes = accounts.flatMap((a) => this.#db.sessionsOf(a.platform, a.user_id).map((s) => s.hash));
    this.#revoke(hashes);
    this.#sendApp(app, { kind: 'revoke_result', req: frame.req, revoked: hashes.length });
    return true;
  }

  #onSessionsQuery(app, frame) {
    const accounts = accountsList(frame.accounts);
    if (!isText(frame.req, 64) || !accounts) return false;
    const sessions = accounts.flatMap((a) =>
      this.#db.sessionsOf(a.platform, a.user_id).map((s) => ({
        sid: s.sid,
        ua: s.ua,
        here: s.channels.includes(app.channel),
        created_ms: s.created_ms,
        used_ms: s.used_ms,
      })),
    );
    this.#sendApp(app, { kind: 'sessions', req: frame.req, sessions });
    return true;
  }

  #onActionResult(app, frame) {
    if (typeof frame.id !== 'string' || typeof frame.ok !== 'boolean') return false;
    const waiting = this.#waiting.get(frame.id);
    // Late (after 8 s) or someone else's: dropped.
    if (!waiting || waiting.channel !== app.channel) return true;
    clearTimeout(waiting.timer);
    this.#waiting.delete(frame.id);
    waiting.resolve(frame);
    return true;
  }

  #recomputeWatch(channels) {
    for (const channel of new Set(channels)) {
      const app = this.#apps.get(channel);
      if (!app) continue;
      const ids = new Set();
      for (const entry of this.#pages.values()) {
        for (const h of entry.heroes) if (h.channel === channel) ids.add(h.hero_id);
      }
      const heroIds = [...ids].sort();
      const key = heroIds.join('\n');
      if (key === app.watchKey) continue;
      app.watchKey = key;
      this.#sendApp(app, { kind: 'watch', hero_ids: heroIds });
    }
  }

  // =========================================================================================
  // Sessions
  // =========================================================================================

  /** The session for a cookie token: {state: 'none' | 'revoked' | 'ok', session?}. */
  sessionFor(token) {
    if (!token) return { state: 'none' };
    const session = this.#db.session(hashToken(token));
    if (!session) return { state: 'revoked' };
    if (this.#now() - session.used_ms > LIMITS.sessionIdleMs) {
      this.#revoke([session.hash]);
      return { state: 'revoked' };
    }
    return { state: 'ok', session };
  }

  /** Marks a session used (at most once a minute); true when the cookie should be sent again. */
  touch(session) {
    const now = this.#now();
    const since = now - session.used_ms;
    if (since > MINUTE) this.#db.touchSession(session.hash, now);
    return since > DAY;
  }

  meOf(session) {
    if (!session) return null;
    return {
      platform: session.platform,
      user_id: session.user_id,
      name: session.name,
      sid: session.sid,
      created_ms: session.created_ms,
      forge_from_ms: session.created_ms + LIMITS.forgeWaitMs,
      // Relay addition: channel keys this browser may act in (null = every channel).
      channels: UNLOCK_SCOPE === 'all' ? null : [...session.channels],
    };
  }

  /** Deletes sessions and tells their open pages (design §9 step 6). */
  #revoke(hashes) {
    for (const hash of new Set(hashes)) {
      this.#db.deleteSession(hash);
      this.#tellRevoked(hash);
    }
  }

  revokeSessions(hashes) {
    this.#revoke(hashes);
  }

  #tellRevoked(hash) {
    for (const entry of this.#pages.values()) {
      for (const socket of entry.sockets) {
        if (socket.lume.hash !== hash) continue;
        socket.lume.hash = null;
        socket.lume.me = null;
        socket.lume.owner = false;
        this.#sendPage(socket, { kind: 'session', state: 'revoked' });
      }
    }
  }

  /** Privacy changed for an account: every page showing one of its heroes gets a fresh view. */
  privacyChanged(account) {
    const touched = new Map([[viewerKey(account.platform, account.user_id), account]]);
    for (const { channel, hero_id: heroId } of this.#db.accountsOf(account.platform, account.user_id)) {
      for (const a of this.#db.heroAccounts(channel, heroId)) touched.set(viewerKey(a.platform, a.user_id), a);
    }
    for (const [key, a] of touched) {
      const entry = this.#pages.get(key);
      if (!entry) continue;
      for (const socket of entry.sockets) {
        const view = this.viewerPayload(a.platform, a.user_id, socket.lume.me);
        socket.lume.owner = view.owner;
        this.#sendPage(socket, { kind: 'viewer', ...view.payload });
      }
    }
  }

  // =========================================================================================
  // Unlock (design §9)
  // =========================================================================================

  startUnlock({ ua, browserHash, replaces }) {
    const now = this.#now();
    if (replaces) {
      const old = this.#unlocks.get(replaces);
      if (old) {
        this.#unlocks.delete(replaces);
        if (this.#codes.get(old.code) === replaces) this.#codes.delete(old.code);
      }
    }
    let code;
    do {
      code = String(Math.floor(Math.random() * 1e6)).padStart(6, '0');
    } while (this.#codes.has(code));
    const id = newPendingId();
    this.#unlocks.set(id, {
      code,
      ua,
      created: now,
      expires: now + LIMITS.unlockTtlMs,
      browserHash: browserHash ?? null,
      done: null,
    });
    this.#codes.set(code, id);
    return { id, code, expires_in_ms: LIMITS.unlockTtlMs };
  }

  /** {state: 'waiting' | 'expired'} or {state: 'done', token (null = keep the cookie), me}. */
  pollUnlock(id) {
    const pending = id ? this.#unlocks.get(id) : null;
    if (!pending) return { state: 'expired' };
    if (pending.done) {
      this.#unlocks.delete(id);
      const session = this.#db.session(pending.done.hash);
      if (!session) return { state: 'expired' };
      return { state: 'done', token: pending.done.token, me: this.meOf(session) };
    }
    if (this.#now() > pending.expires) {
      this.#unlocks.delete(id);
      if (this.#codes.get(pending.code) === id) this.#codes.delete(pending.code);
      return { state: 'expired' };
    }
    return { state: 'waiting' };
  }

  // =========================================================================================
  // Viewer pages
  // =========================================================================================

  /**
   * §6.3 payload for (platform, user_id) as seen by `me` (null = a visitor). Also returns whether
   * `me` owns the page.
   */
  viewerPayload(platform, userId, me) {
    const viewer = { platform, user_id: userId };
    const isMe = Boolean(me && same(me, viewer));
    const now = this.#now();
    const rows = this.#db
      .accountsOf(platform, userId)
      .map((r) => ({ ...r, stored: this.#db.hero(r.channel, r.hero_id), accounts: this.#db.heroAccounts(r.channel, r.hero_id) }))
      .filter((r) => r.stored);
    const ownsHero = (accounts) => isMe || Boolean(me && accounts.some((a) => same(a, me)));
    const owner = isMe || rows.some((r) => ownsHero(r.accounts));
    let name = '';
    for (const r of rows) {
      const found = r.stored.hero?.accounts?.find((a) => same(a, viewer));
      if (typeof found?.name === 'string' && found.name) {
        name = found.name;
        break;
      }
    }
    if (!name && isMe) name = me.name;
    const isPrivate = this.#db.isPrivate(platform, userId);
    const channels = [];
    if (!isPrivate || owner) {
      for (const r of rows) {
        if (!owner && r.stored.banned) continue;
        if (!owner && r.accounts.some((a) => this.#db.isPrivate(a.platform, a.user_id))) continue;
        const app = this.#apps.get(r.channel);
        const saved = this.#db.channel(r.channel);
        channels.push({
          channel: r.channel,
          online: Boolean(app),
          seen_ms: app ? now : (saved?.seen_ms ?? r.stored.updated_ms),
          status: publicStatus(app?.status ?? saved?.status ?? null),
          hero: r.stored.banned ? null : r.stored.hero,
          banned: r.stored.banned,
          updated_ms: r.stored.updated_ms,
        });
      }
    }
    const live = (c) => (c.online && c.status?.live_open === true ? 1 : 0);
    channels.sort((a, b) => live(b) - live(a) || b.updated_ms - a.updated_ms);
    return {
      owner,
      payload: {
        proto: 1,
        platform,
        user_id: userId,
        name,
        slug: slugOf(platform, userId),
        private: isPrivate,
        me,
        channels: channels.slice(0, LIMITS.maxChannelsOnPage),
      },
    };
  }

  /** Whether one more page socket may open from `ip`: 0 or a refusal status. */
  pageSocketRoom(ip) {
    if (this.#pageCount >= LIMITS.pageSocketsTotal) return 503;
    if ((this.#pagesPerIp.get(ip) ?? 0) >= LIMITS.pageSocketsPerIp) return 429;
    return 0;
  }

  attachPage(socket, { platform, userId, session, ip }) {
    const key = viewerKey(platform, userId);
    let entry = this.#pages.get(key);
    const isNew = !entry;
    if (!entry) {
      entry = { platform, user_id: userId, sockets: new Set(), heroes: this.#db.accountsOf(platform, userId) };
      this.#pages.set(key, entry);
    }
    entry.sockets.add(socket);
    this.#pageCount += 1;
    this.#pagesPerIp.set(ip, (this.#pagesPerIp.get(ip) ?? 0) + 1);
    const me = this.meOf(session);
    const view = this.viewerPayload(platform, userId, me);
    socket.lume = { platform, user_id: userId, hash: session?.hash ?? null, me, owner: view.owner, alive: true };
    socket.on('pong', () => {
      socket.lume.alive = true;
    });
    socket.on('close', () => {
      entry.sockets.delete(socket);
      this.#pageCount -= 1;
      const left = (this.#pagesPerIp.get(ip) ?? 1) - 1;
      if (left <= 0) this.#pagesPerIp.delete(ip);
      else this.#pagesPerIp.set(ip, left);
      if (!this.#closed && entry.sockets.size === 0 && this.#pages.get(key) === entry) {
        this.#pages.delete(key);
        this.#recomputeWatch(entry.heroes.map((h) => h.channel));
      }
    });
    socket.on('error', () => socket.terminate());
    this.#sendPage(socket, { kind: 'hello', proto: 1, me });
    this.#sendPage(socket, { kind: 'viewer', ...view.payload });
    if (isNew) this.#recomputeWatch(entry.heroes.map((h) => h.channel));
  }

  #sendPage(socket, frame) {
    if (socket.readyState === 1) socket.send(JSON.stringify(frame));
  }

  #canSee(socket, accounts) {
    const ctx = socket.lume;
    if (ctx.owner) return true;
    if (ctx.me && accounts.some((a) => same(a, ctx.me))) return true;
    if (this.#db.isPrivate(ctx.platform, ctx.user_id)) return false;
    return !accounts.some((a) => this.#db.isPrivate(a.platform, a.user_id));
  }

  #toViewer(account, frame) {
    const entry = this.#pages.get(viewerKey(account.platform, account.user_id));
    if (entry) for (const socket of entry.sockets) this.#sendPage(socket, frame);
  }

  #toChannelPages(channel, frame) {
    for (const entry of this.#pages.values()) {
      if (!entry.heroes.some((h) => h.channel === channel)) continue;
      for (const socket of entry.sockets) {
        if (!socket.lume.owner && this.#db.isPrivate(entry.platform, entry.user_id)) continue;
        this.#sendPage(socket, frame);
      }
    }
  }

  /** A hero left a channel's store: its pages drop it (owners get a fresh view for "banned"). */
  #tellGone(channel, heroId, accounts, { refreshOwners = false } = {}) {
    for (const account of accounts) {
      const entry = this.#pages.get(viewerKey(account.platform, account.user_id));
      if (!entry) continue;
      for (const socket of entry.sockets) {
        this.#sendPage(socket, { kind: 'hero_gone', channel, hero_id: heroId });
        if (refreshOwners && socket.lume.owner) {
          const view = this.viewerPayload(entry.platform, entry.user_id, socket.lume.me);
          this.#sendPage(socket, { kind: 'viewer', ...view.payload });
        }
      }
    }
    this.#refreshViewers(accounts, [channel]);
  }

  /** Re-reads which heroes the open pages of these accounts show, then the watch sets. */
  #refreshViewers(accounts, channels) {
    const touched = new Set(channels);
    for (const account of accounts) {
      const entry = this.#pages.get(viewerKey(account.platform, account.user_id));
      if (!entry) continue;
      for (const h of entry.heroes) touched.add(h.channel);
      entry.heroes = this.#db.accountsOf(entry.platform, entry.user_id);
      for (const h of entry.heroes) touched.add(h.channel);
    }
    this.#recomputeWatch([...touched]);
  }

  // =========================================================================================
  // Page actions (design §5.2)
  // =========================================================================================

  /** Runs the relay's checks in order and forwards. Returns {status, body}. */
  async action(sessionState, body) {
    const refuse = (code, extra) => ({ status: httpStatusOf(code), body: refusal(code, extra) });
    // 1. body
    if (
      !body ||
      typeof body !== 'object' ||
      !isChannelKey(body.channel) ||
      !isHeroId(body.hero_id) ||
      !isInt(body.rev) ||
      !isAction(body.action)
    ) {
      return refuse('bad_request');
    }
    // 2. session
    if (sessionState.state === 'none') return refuse('not_signed_in');
    if (sessionState.state !== 'ok') return refuse('session_revoked');
    const session = sessionState.session;
    const { channel, hero_id: heroId, action } = body;
    const app = this.#apps.get(channel);
    const prefix = typeof app?.status?.prefix === 'string' ? app.status.prefix : '!';
    // 3. hero and ownership
    const stored = this.#db.hero(channel, heroId);
    const linked = stored ? this.#db.heroAccounts(channel, heroId) : [];
    const mine = linked.some((a) => same(a, session));
    if (!stored || !mine) return refuse('not_owner', { prefix });
    if (stored.banned) return refuse('banned', { prefix });
    if (!stored.hero?.accounts?.some((a) => same(a, session))) return refuse('not_owner', { prefix });
    // 3b. per-channel unlock (UNLOCK_SCOPE)
    if (!sessionMayAct(session, channel)) return refuse('not_unlocked_here', { prefix });
    // 4. the channel's app
    if (!app) return refuse('channel_offline', { prefix });
    const status = app.status;
    if (!status || !isInt(status.proto, 1)) return refuse('old_app', { prefix });
    if (status.panel_on !== true) return refuse('panel_off', { prefix });
    if (status.game_on !== true || status.running !== true) return refuse('game_off', { prefix });
    if (status.live_open !== true) return refuse('live_closed', { prefix });
    // 5. new browser
    const now = this.#now();
    const age = now - session.created_ms;
    if (action.type === 'forge_confirm' && age < LIMITS.forgeWaitMs) {
      return refuse('too_new', { prefix, retryAfterMs: LIMITS.forgeWaitMs - age });
    }
    // 6. limits: every window is checked before any is counted
    const keys = [
      [`act:s:${session.hash}`, LIMITS.actionsPerSessionSecond, SECOND],
      [`act:h:${channel}:${heroId}`, LIMITS.actionsPerHeroMinute, MINUTE],
      [`act:c:${channel}`, LIMITS.actionsPerChannelSecond, SECOND],
    ];
    const wait = Math.max(...keys.map(([k, n, w]) => this.windows.check(k, n, w)));
    if (wait > 0) return refuse('rate_limited', { prefix, retryAfterMs: wait });
    for (const [k, , w] of keys) this.windows.add(k, w);

    const id = newActionId();
    const answer = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        resolve(null);
      }, this.#actionTimeoutMs);
      timer.unref?.();
      this.#waiting.set(id, { channel, resolve, timer });
      this.#sendApp(app, {
        kind: 'action',
        id,
        hero_id: heroId,
        as: { platform: session.platform, user_id: session.user_id },
        session: { sid: session.sid, created_ms: session.created_ms, claimed_here: session.channels.includes(channel) },
        rev: body.rev,
        action,
      });
    });
    if (!answer) return refuse('no_answer', { prefix });
    const { kind: _, id: __, ...rest } = answer;
    return { status: rest.ok ? 200 : httpStatusOf(rest.code), body: rest };
  }

  /** For tests and the fake scripts. */
  stats() {
    return { apps: this.#apps.size, pages: this.#pageCount, waiting: this.#waiting.size, unlocks: this.#unlocks.size };
  }
}
