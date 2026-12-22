// The streamer's app signs in with its EZ Stream access token: an EdDSA JWT the accounts API
// mints for the audience `ezs-relay`. It is checked here offline, with public keys only (design §3.1).
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';

const PINNED = JSON.parse(readFileSync(new URL('./ezs-keys.json', import.meta.url), 'utf8'));
const HOUR_MS = 60 * 60 * 1000;
const UNKNOWN_KID_EVERY_MS = 60 * 1000;
/** A token this much past its expiry still opens a socket: clocks differ a little. */
export const EXPIRY_SKEW_MS = 60 * 1000;

export class TokenError extends Error {}

const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/**
 * Keys by kid. `keys`: [{kid, x}] replaces the pinned list (tests). `url`: where fresh access keys
 * are published (null = never fetch). `devFile`: a local JWKS file read again on every unknown kid.
 */
export class KeyRing {
  #keys = new Map();
  #url;
  #devFile;
  #fetch;
  #now;
  #lastFetch = 0;
  #lastUnknown = -Infinity;
  #timer = null;

  constructor({ keys = null, url = null, devFile = null, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
    this.#url = url;
    this.#devFile = devFile;
    this.#fetch = fetchImpl;
    this.#now = now;
    for (const key of keys ?? PINNED.keys) this.#add(key);
    if (devFile) this.#readDevFile();
    if (url) {
      void this.refresh();
      this.#timer = setInterval(() => void this.refresh(), HOUR_MS);
      this.#timer.unref();
    }
  }

  #add({ kid, x }) {
    if (typeof kid !== 'string' || typeof x !== 'string') return;
    try {
      this.#keys.set(kid, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' }));
    } catch {
      // A key that does not parse is skipped; the others keep working.
    }
  }

  #readDevFile() {
    try {
      for (const key of JSON.parse(readFileSync(this.#devFile, 'utf8')).keys ?? []) this.#add(key);
    } catch {
      // Not written yet: the fake app writes it when it starts.
    }
  }

  async refresh() {
    if (!this.#url) return;
    this.#lastFetch = this.#now();
    try {
      const answer = await this.#fetch(this.#url, { signal: AbortSignal.timeout(10_000) });
      if (!answer.ok) return;
      const { keys } = await answer.json();
      for (const key of keys ?? []) if (key.purpose === 'access') this.#add(key);
    } catch {
      // Offline for a moment: the keys already held keep working.
    }
  }

  async #find(kid) {
    if (this.#keys.has(kid)) return this.#keys.get(kid);
    if (this.#devFile) this.#readDevFile();
    if (!this.#keys.has(kid) && this.#url && this.#now() - this.#lastUnknown >= UNKNOWN_KID_EVERY_MS) {
      this.#lastUnknown = this.#now();
      await this.refresh();
    }
    return this.#keys.get(kid) ?? null;
  }

  close() {
    if (this.#timer) clearInterval(this.#timer);
  }

  /**
   * The token's account, device and expiry, or a TokenError. `env`: the API environment the relay
   * accepts (`prod` in production).
   */
  async verify(token, env) {
    if (typeof token !== 'string' || token.length > 8192) throw new TokenError('no token');
    const parts = token.split('.');
    if (parts.length !== 3) throw new TokenError('malformed');
    let header;
    let claims;
    try {
      header = decode(parts[0]);
      claims = decode(parts[1]);
    } catch {
      throw new TokenError('malformed');
    }
    if (header.alg !== 'EdDSA' || header.typ !== 'at+jwt' || typeof header.kid !== 'string') {
      throw new TokenError('wrong kind');
    }
    const key = await this.#find(header.kid);
    if (!key) throw new TokenError('unknown key');
    const ok = verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
    if (!ok) throw new TokenError('bad signature');
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== 'ezs-accounts' || !audience.includes('ezs-relay') || claims.env !== env) {
      throw new TokenError('not for the relay');
    }
    if (typeof claims.sub !== 'string' || !claims.sub || typeof claims.did !== 'string') {
      throw new TokenError('no account');
    }
    const expMs = Number(claims.exp) * 1000;
    if (!Number.isFinite(expMs) || expMs <= this.#now() - EXPIRY_SKEW_MS) throw new TokenError('expired');
    return { sub: claims.sub, did: claims.did, expMs };
  }
}
