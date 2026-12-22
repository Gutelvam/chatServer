// What the relay keeps for "Meu Lume" (design §10.1): the latest snapshot per (channel, hero),
// which accounts point at which hero, browser sessions (hashes only) and the private flag.
// node:sqlite ships with Node 22.13+, so there is no new dependency.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { slugOf } from './ids.js';

const DAY_MS = 24 * 60 * 60 * 1000;
export const RETENTION_MS = 90 * DAY_MS;
export const MAX_HEROES_PER_CHANNEL = 5000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS channels (channel TEXT PRIMARY KEY, status_json TEXT, seen_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS heroes (channel TEXT NOT NULL, hero_id TEXT NOT NULL, season INTEGER NOT NULL,
  rev INTEGER NOT NULL, json TEXT, banned INTEGER NOT NULL DEFAULT 0, updated_ms INTEGER NOT NULL,
  PRIMARY KEY (channel, hero_id));
CREATE TABLE IF NOT EXISTS accounts (platform TEXT NOT NULL, user_id TEXT NOT NULL, channel TEXT NOT NULL,
  hero_id TEXT NOT NULL, slug TEXT NOT NULL, PRIMARY KEY (platform, user_id, channel));
CREATE INDEX IF NOT EXISTS accounts_slug ON accounts (slug);
CREATE INDEX IF NOT EXISTS accounts_hero ON accounts (channel, hero_id);
CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, sid TEXT NOT NULL, platform TEXT NOT NULL,
  user_id TEXT NOT NULL, name TEXT NOT NULL, ua TEXT NOT NULL, claimed_channel TEXT NOT NULL,
  created_ms INTEGER NOT NULL, used_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS sessions_account ON sessions (platform, user_id);
-- Channels a session was unlocked in (an unlock covers one channel; see hub.js UNLOCK_SCOPE).
CREATE TABLE IF NOT EXISTS session_channels (hash TEXT NOT NULL, channel TEXT NOT NULL,
  PRIMARY KEY (hash, channel));
CREATE TABLE IF NOT EXISTS privacy (platform TEXT NOT NULL, user_id TEXT NOT NULL, private INTEGER NOT NULL,
  PRIMARY KEY (platform, user_id));
`;

const parse = (text) => (text == null ? null : JSON.parse(text));
const accountOf = (row) => ({ platform: row.platform, user_id: row.user_id });

export class LumeDb {
  #db;
  #q;

  /** `path`: a file, or ':memory:'. */
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.#db.exec(SCHEMA);
    const p = (sql) => this.#db.prepare(sql);
    this.#q = {
      channel: p('SELECT status_json, seen_ms FROM channels WHERE channel = ?'),
      saveChannel: p(
        'INSERT INTO channels (channel, status_json, seen_ms) VALUES (?, ?, ?) ' +
          'ON CONFLICT(channel) DO UPDATE SET status_json = excluded.status_json, seen_ms = excluded.seen_ms',
      ),
      touchChannel: p('UPDATE channels SET seen_ms = ? WHERE channel = ?'),
      countHeroes: p('SELECT COUNT(*) AS n FROM heroes WHERE channel = ? AND banned = 0'),
      countAll: p('SELECT COUNT(*) AS n FROM heroes WHERE channel = ?'),
      hero: p('SELECT season, rev, json, banned, updated_ms FROM heroes WHERE channel = ? AND hero_id = ?'),
      putHero: p(
        'INSERT INTO heroes (channel, hero_id, season, rev, json, banned, updated_ms) VALUES (?, ?, ?, ?, ?, 0, ?) ' +
          'ON CONFLICT(channel, hero_id) DO UPDATE SET season = excluded.season, rev = excluded.rev, ' +
          'json = excluded.json, banned = 0, updated_ms = excluded.updated_ms',
      ),
      tombstone: p('UPDATE heroes SET json = NULL, banned = 1, updated_ms = ? WHERE channel = ? AND hero_id = ?'),
      deleteHero: p('DELETE FROM heroes WHERE channel = ? AND hero_id = ?'),
      oldest: p('SELECT hero_id FROM heroes WHERE channel = ? ORDER BY updated_ms ASC LIMIT ?'),
      seasonHeroes: p('SELECT hero_id FROM heroes WHERE channel = ? AND season < ?'),
      heroAccounts: p('SELECT platform, user_id FROM accounts WHERE channel = ? AND hero_id = ?'),
      deleteHeroAccounts: p('DELETE FROM accounts WHERE channel = ? AND hero_id = ?'),
      putAccount: p(
        'INSERT OR REPLACE INTO accounts (platform, user_id, channel, hero_id, slug) VALUES (?, ?, ?, ?, ?)',
      ),
      accountsOf: p('SELECT channel, hero_id FROM accounts WHERE platform = ? AND user_id = ?'),
      slug: p('SELECT platform, user_id FROM accounts WHERE slug = ? ORDER BY rowid ASC LIMIT 1'),
      session: p('SELECT * FROM sessions WHERE hash = ?'),
      putSession: p(
        'INSERT INTO sessions (hash, sid, platform, user_id, name, ua, claimed_channel, created_ms, used_ms) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ),
      touchSession: p('UPDATE sessions SET used_ms = ? WHERE hash = ?'),
      renameSession: p('UPDATE sessions SET name = ? WHERE hash = ?'),
      deleteSession: p('DELETE FROM sessions WHERE hash = ?'),
      sessionsOf: p('SELECT * FROM sessions WHERE platform = ? AND user_id = ? ORDER BY used_ms DESC'),
      addSessionChannel: p('INSERT OR IGNORE INTO session_channels (hash, channel) VALUES (?, ?)'),
      sessionChannels: p('SELECT channel FROM session_channels WHERE hash = ?'),
      deleteSessionChannels: p('DELETE FROM session_channels WHERE hash = ?'),
      privacy: p('SELECT private FROM privacy WHERE platform = ? AND user_id = ?'),
      setPrivacy: p(
        'INSERT INTO privacy (platform, user_id, private) VALUES (?, ?, ?) ' +
          'ON CONFLICT(platform, user_id) DO UPDATE SET private = excluded.private',
      ),
    };
  }

  close() {
    this.#db.close();
  }

  #tx(work) {
    this.#db.exec('BEGIN');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  // ---- channels ----

  channel(channel) {
    const row = this.#q.channel.get(channel);
    return row ? { status: parse(row.status_json), seen_ms: Number(row.seen_ms) } : null;
  }

  saveChannel(channel, status, seenMs) {
    this.#q.saveChannel.run(channel, status == null ? null : JSON.stringify(status), seenMs);
  }

  touchChannel(channel, seenMs) {
    this.#q.touchChannel.run(seenMs, channel);
  }

  // ---- heroes ----

  storedHeroes(channel) {
    return Number(this.#q.countHeroes.get(channel).n);
  }

  hero(channel, heroId) {
    const row = this.#q.hero.get(channel, heroId);
    if (!row) return null;
    return {
      season: Number(row.season),
      rev: Number(row.rev),
      hero: parse(row.json),
      banned: row.banned === 1,
      updated_ms: Number(row.updated_ms),
    };
  }

  heroAccounts(channel, heroId) {
    return this.#q.heroAccounts.all(channel, heroId).map(accountOf);
  }

  /**
   * Stores a snapshot and rewrites its accounts. Returns the accounts it had before (to tell pages
   * that lost it) and the heroes evicted by the per-channel cap.
   */
  putHero(channel, hero, nowMs) {
    return this.#tx(() => {
      const before = this.heroAccounts(channel, hero.hero_id);
      const isNew = !this.#q.hero.get(channel, hero.hero_id);
      this.#q.putHero.run(channel, hero.hero_id, hero.season, hero.rev, JSON.stringify(hero), nowMs);
      this.#q.deleteHeroAccounts.run(channel, hero.hero_id);
      for (const { platform, user_id: userId } of hero.accounts) {
        this.#q.putAccount.run(platform, userId, channel, hero.hero_id, slugOf(platform, userId));
      }
      const evicted = [];
      if (isNew) {
        const over = Number(this.#q.countAll.get(channel).n) - MAX_HEROES_PER_CHANNEL;
        if (over > 0) {
          for (const { hero_id: id } of this.#q.oldest.all(channel, over)) {
            evicted.push({ hero_id: id, accounts: this.heroAccounts(channel, id) });
            this.#q.deleteHero.run(channel, id);
            this.#q.deleteHeroAccounts.run(channel, id);
          }
        }
      }
      return { before, evicted };
    });
  }

  /** Banned: data dropped, the row and its accounts kept as a tombstone. */
  tombstone(channel, heroId, nowMs) {
    this.#q.tombstone.run(nowMs, channel, heroId);
    return this.heroAccounts(channel, heroId);
  }

  deleteHero(channel, heroId) {
    return this.#tx(() => {
      const accounts = this.heroAccounts(channel, heroId);
      this.#q.deleteHero.run(channel, heroId);
      this.#q.deleteHeroAccounts.run(channel, heroId);
      return accounts;
    });
  }

  /** "Nova temporada": every hero of an older season goes. */
  deleteSeasonsBefore(channel, season) {
    return this.#tx(() =>
      this.#q.seasonHeroes.all(channel, season).map(({ hero_id: heroId }) => {
        const accounts = this.heroAccounts(channel, heroId);
        this.#q.deleteHero.run(channel, heroId);
        this.#q.deleteHeroAccounts.run(channel, heroId);
        return { hero_id: heroId, accounts };
      }),
    );
  }

  accountsOf(platform, userId) {
    return this.#q.accountsOf.all(platform, userId).map((r) => ({ channel: r.channel, hero_id: r.hero_id }));
  }

  bySlug(slug) {
    const row = this.#q.slug.get(slug);
    return row ? accountOf(row) : null;
  }

  // ---- sessions ----

  session(hash) {
    const row = this.#q.session.get(hash);
    if (!row) return null;
    return {
      ...row,
      created_ms: Number(row.created_ms),
      used_ms: Number(row.used_ms),
      channels: this.#q.sessionChannels.all(hash).map((r) => r.channel),
    };
  }

  createSession(s) {
    this.#tx(() => {
      this.#q.putSession.run(s.hash, s.sid, s.platform, s.user_id, s.name, s.ua, s.claimed_channel, s.created_ms, s.used_ms);
      this.#q.addSessionChannel.run(s.hash, s.claimed_channel);
    });
  }

  addSessionChannel(hash, channel) {
    this.#q.addSessionChannel.run(hash, channel);
  }

  touchSession(hash, usedMs) {
    this.#q.touchSession.run(usedMs, hash);
  }

  renameSession(hash, name) {
    this.#q.renameSession.run(name, hash);
  }

  deleteSession(hash) {
    this.#tx(() => {
      this.#q.deleteSession.run(hash);
      this.#q.deleteSessionChannels.run(hash);
    });
  }

  sessionsOf(platform, userId) {
    return this.#q.sessionsOf.all(platform, userId).map((row) => ({
      ...row,
      created_ms: Number(row.created_ms),
      used_ms: Number(row.used_ms),
      channels: this.#q.sessionChannels.all(row.hash).map((r) => r.channel),
    }));
  }

  // ---- privacy ----

  isPrivate(platform, userId) {
    return this.#q.privacy.get(platform, userId)?.private === 1;
  }

  setPrivate(platform, userId, value) {
    this.#q.setPrivacy.run(platform, userId, value ? 1 : 0);
  }

  // ---- retention (hourly and at boot) ----

  /** Removes what is past 90 days. Returns what went, for the hub to tell open pages. */
  sweep(nowMs) {
    const cutoff = nowMs - RETENTION_MS;
    return this.#tx(() => {
      const oldHeroes = this.#db
        .prepare('SELECT channel, hero_id FROM heroes WHERE updated_ms < ?')
        .all(cutoff)
        .map((r) => ({ channel: r.channel, hero_id: r.hero_id, accounts: this.heroAccounts(r.channel, r.hero_id) }));
      this.#db.prepare('DELETE FROM heroes WHERE updated_ms < ?').run(cutoff);
      this.#db.prepare('DELETE FROM channels WHERE seen_ms < ?').run(cutoff);
      this.#db
        .prepare(
          'DELETE FROM accounts WHERE NOT EXISTS (SELECT 1 FROM heroes h WHERE h.channel = accounts.channel AND h.hero_id = accounts.hero_id)',
        )
        .run();
      const oldSessions = this.#db.prepare('SELECT hash FROM sessions WHERE used_ms < ?').all(cutoff).map((r) => r.hash);
      this.#db.prepare('DELETE FROM sessions WHERE used_ms < ?').run(cutoff);
      this.#db
        .prepare('DELETE FROM session_channels WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.hash = session_channels.hash)')
        .run();
      this.#db
        .prepare(
          'DELETE FROM privacy WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.platform = privacy.platform AND a.user_id = privacy.user_id)',
        )
        .run();
      return { heroes: oldHeroes, sessions: oldSessions };
    });
  }
}
