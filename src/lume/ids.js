// Names that the app, the relay and the site compute the same way, with no round trip:
// the viewer's short slug and the channel's public key (design §3).
import { createHash, randomBytes } from 'node:crypto';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** RFC 4648 base32, lowercase, no padding. */
export function base32lower(bytes) {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest();

/** What pages see of a channel: never the account id. */
export const channelKey = (sub) => base32lower(sha256(`ezs-ch:${sub}`)).slice(0, 10);

/** `ezstreams.pro/l/<slug>`. */
export const slugOf = (platform, userId) =>
  base32lower(sha256(`ezs-lume:${platform}:${userId}`)).slice(0, 8);

export const PLATFORMS = ['twitch', 'youtube', 'kick', 'tiktok'];
export const isPlatform = (value) => PLATFORMS.includes(value);
export const isUserId = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= 64 && !/[\0-\x1f]/.test(value);
export const isChannelKey = (value) => typeof value === 'string' && /^[a-z2-7]{10}$/.test(value);
export const isSlug = (value) => typeof value === 'string' && /^[a-z2-7]{8}$/.test(value);
export const isHeroId = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= 64 && !/[\0-\x1f]/.test(value);

export const hashToken = (token) => createHash('sha256').update(token).digest('hex');
export const newSessionToken = () => randomBytes(32).toString('base64url');
export const newPendingId = () => randomBytes(24).toString('base64url');
export const newActionId = () => randomBytes(6).toString('hex');
export const viewerKey = (platform, userId) => `${platform}:${userId}`;
