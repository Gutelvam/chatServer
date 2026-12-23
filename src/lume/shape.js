// The shapes the app sends that pages render (design §5.3, §6.1, §6.2), checked field by field.
// Numbers must be numbers, ids must look like ids, texts are length-capped, links are https.
// A known field with the wrong type rejects the whole frame (the app is buggy or modified).
// Unknown fields are kept only when they are finite numbers or booleans (harmless anywhere on a
// page); anything else unknown is dropped, so nothing the relay did not check reaches a page.
import { isHeroId, isPlatform, isUserId } from './ids.js';

class Bad extends Error {}
const no = () => {
  throw new Bad();
};

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// Control characters other than tab/newline never belong in a text shown on a page.
const CONTROL = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : no());
const bool = (v) => (typeof v === 'boolean' ? v : no());
const text = (max) => (v) => (typeof v === 'string' && v.length <= max && !CONTROL.test(v) ? v : no());
const id = (v) => (typeof v === 'string' && /^[a-z0-9_]{1,48}$/.test(v) && v !== '__proto__' ? v : no());
const fp = (v) => (typeof v === 'string' && /^[0-9a-f]{16}$/.test(v) ? v : no());
const https = (v) => (typeof v === 'string' && v.length <= 300 && /^https:\/\/[^\s"'<>`\\]+$/.test(v) ? v : no());

const opt = (f) => (v) => (v === undefined ? undefined : f(v));
const orNull = (f) => (v) => (v === null ? null : f(v));
const optNull = (f) => opt(orNull(f));
const list = (f, max, min = 0) => (v) =>
  Array.isArray(v) && v.length >= min && v.length <= max ? v.map((x) => f(x)) : no();

/** `{id: number}`, e.g. `base_bonus` and `set_bonus.bonus`. */
const numbers = (maxKeys) => (v) => {
  if (!plain(v)) no();
  const keys = Object.keys(v);
  if (keys.length > maxKeys) no();
  const out = {};
  for (const k of keys) out[id(k)] = num(v[k]);
  return out;
};

/** An object with these fields; unknown fields kept only as finite numbers or booleans. */
const shape = (fields) => (v) => {
  if (!plain(v)) no();
  const out = {};
  for (const [k, f] of Object.entries(fields)) {
    const got = f(v[k]);
    if (got !== undefined) out[k] = got;
  }
  for (const [k, x] of Object.entries(v)) {
    if (Object.hasOwn(fields, k) || !/^[a-z0-9_]{1,48}$/.test(k) || k === '__proto__') continue;
    if ((typeof x === 'number' && Number.isFinite(x)) || typeof x === 'boolean') out[k] = x;
  }
  return out;
};

const NAME = 100;
const LINE = 300;

const item = shape({
  number: opt(num),
  fp: opt(fp),
  slot: opt(id),
  base: opt(id),
  name_pt: opt(text(NAME)),
  name_en: opt(text(NAME)),
  set: optNull(id),
  rarity: opt(id),
  item_level: opt(num),
  base_bonus: optNull(numbers(16)),
  base_bonus_text_pt: opt(text(LINE)),
  base_bonus_text_en: opt(text(LINE)),
  affixes: opt(
    list(
      shape({
        index: opt(num),
        kind: opt(id),
        value: opt(num),
        text_pt: opt(text(LINE)),
        text_en: opt(text(LINE)),
      }),
      16,
    ),
  ),
  rerolled: opt(bool),
});

const attribute = shape({ points: opt(num), next_cost: optNull(num), cap: opt(num) });
const ATTRS = ['for', 'vit', 'def', 'agi', 'sorte', 'sab'];

const account = (v) => {
  if (!plain(v) || !isPlatform(v.platform) || !isUserId(v.user_id)) no();
  const out = { platform: v.platform, user_id: v.user_id };
  if (v.name !== undefined) out.name = text(NAME)(v.name);
  return out;
};

const heroShape = shape({
  hero_id: (v) => (isHeroId(v) ? v : no()),
  season: (v) => (Number.isSafeInteger(v) && v >= 0 ? v : no()),
  rev: (v) => (Number.isSafeInteger(v) && v >= 0 ? v : no()),
  name: opt(text(NAME)),
  accounts: list(account, 8, 1),
  present: opt(bool),
  alive: opt(bool),
  meditating: opt(bool),
  class: opt(id),
  tier: opt(num),
  title: opt(text(NAME)),
  level: opt(num),
  xp: opt(num),
  xp_next: optNull(num),
  gold: opt(num),
  essence: opt(num),
  cores: opt(list(num, 3)),
  attributes: opt((v) => {
    if (!plain(v)) no();
    const out = {};
    for (const k of Object.keys(v)) {
      if (!ATTRS.includes(k)) no();
      out[k] = attribute(v[k]);
    }
    return out;
  }),
  attr_order: opt(list(id, 6)),
  forge_ilvl: opt(num),
  compact: opt(num),
  worn: opt(list(item, 8)),
  bag: opt(list(item, 500)),
  set_bonus: optNull(
    shape({
      set: opt(id),
      name_pt: opt(text(NAME)),
      name_en: opt(text(NAME)),
      rarity: opt(id),
      pieces: opt(num),
      bonus: opt(numbers(16)),
      text_pt: opt(text(LINE)),
      text_en: opt(text(LINE)),
    }),
  ),
  full_set: optNull(shape({ rarity: opt(id), item_level: opt(num) })),
});

const coresCost = shape({ tier: num, amount: num });

const channelShape = shape({
  proto: (v) => (Number.isSafeInteger(v) && v >= 0 ? v : no()),
  app_version: opt(text(32)),
  name: opt(text(NAME)),
  platforms: opt(
    list(
      shape({
        platform: opt((v) => (isPlatform(v) ? v : no())),
        name: opt(text(NAME)),
        url: optNull(https),
        live: optNull(bool),
      }),
      8,
    ),
  ),
  panel_on: opt(bool),
  game_on: opt(bool),
  running: opt(bool),
  paused: opt(bool),
  live_open: opt(bool),
  plan: opt(id),
  english: opt(bool),
  prefix: opt(text(8)),
  season: opt(num),
  zone: opt(num),
  wave: opt(num),
  heroes_present: opt(num),
  classes_open: opt(list(id, 8)),
  forge_ilvl: opt(num),
  inventory_cap: opt(num),
  forge_catalog: opt((v) => {
    if (!plain(v) || Object.keys(v).length > 8) no();
    const out = {};
    for (const k of Object.keys(v)) {
      out[id(k)] = list(
        shape({
          slot: opt(id),
          base: opt(id),
          set: optNull(id),
          name_pt: opt(text(NAME)),
          name_en: opt(text(NAME)),
          rarities: opt(list(shape({ rarity: opt(id), essence: opt(num), cores: optNull(coresCost) }), 16)),
        }),
        300,
      )(v[k]);
    }
    return out;
  }),
});

const quoteShape = shape({
  quote_id: opt((v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : no())),
  expires_in_ms: opt(num),
  mode: opt(id),
  essence_cost: opt(num),
  cores_cost: optNull(coresCost),
  essence_gain: opt(num),
  cores_gain: opt(num),
  result: optNull(item),
  source: optNull(item),
  target: optNull(item),
  needs_typed: optNull(text(32)),
  balance_after: optNull(shape({ essence: opt(num), cores: opt(list(num, 3)) })),
});

const resultShape = shape({
  ok: bool,
  code: opt(id),
  rule: opt(id),
  text_pt: opt(text(LINE)),
  text_en: opt(text(LINE)),
  rev: optNull(num),
  quote: optNull(quoteShape),
  retry_after_ms: optNull(num),
});

const checked = (f) => (v) => {
  try {
    return f(v);
  } catch (error) {
    if (error instanceof Bad) return null;
    throw error;
  }
};

/** The hero as the relay stores it, or null when a field has the wrong type. */
export const cleanHero = checked(heroShape);
/** The channel status (without `kind`), or null. */
export const cleanChannel = checked(channelShape);
/** An `action_result` without `kind`/`id`, or null. */
export const cleanResult = checked(resultShape);
