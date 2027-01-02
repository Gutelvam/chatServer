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

// ---- Loja Estilo and the Santuário (app add-gold-essence-sinks §9, 0.1.105) ----

const STYLE_MOST = 64;
const STYLE_KINDS = ['title', 'name_color', 'frame', 'trail', 'style_aura', 'skin'];
const BONUSES = ['fury', 'wall', 'breath'];
const styleKind = (v) => (STYLE_KINDS.includes(v) ? v : no());
const bonusId = (v) => (BONUSES.includes(v) ? v : no());
const hexColour = (v) => (typeof v === 'string' && /^#[0-9a-f]{6}$/.test(v) ? v : no());
const whole = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : no());
/** Only the fields named: no unknown number passes (never a money price next to the gold one). */
const exact = (fields) => {
  const f = shape(fields);
  return (v) => {
    const out = f(v);
    for (const k of Object.keys(out)) if (!Object.hasOwn(fields, k)) delete out[k];
    return out;
  };
};
/** One piece of the channel's `style_catalog`: gold + Essência only. */
const styleDef = exact({
  id,
  kind: styleKind,
  tier: (v) => (v === 1 || v === 2 || v === 3 ? v : no()),
  gold: whole,
  essence: whole,
  name_pt: text(NAME),
  name_en: text(NAME),
  color: opt(hexColour),
  gradient: opt(list(hexColour, 4, 2)),
  motif: opt(id),
  sold: opt(bool),
  class: opt(id),
  min_level: opt(whole),
  gives: opt(id),
});
/** The hero's Estilo: owned and worn ids (the kind comes from the catalogue). */
const styleShape = exact({
  owned: list(id, STYLE_MOST),
  worn: opt(
    exact({
      title: optNull(id),
      name_color: optNull(id),
      frame: optNull(id),
      trail: optNull(id),
      style_aura: optNull(id),
      skins: opt(list(id, 8)),
    }),
  ),
  skin_now: optNull(id),
});
/** An offering line: the hero's name (cut to 24 letters, never the whole frame lost) and the gold. */
const offerRow = exact({ hero: (v) => (typeof v === 'string' && !CONTROL.test(v) ? [...v].slice(0, 24).join('') : no()), gold: whole });
/** The channel's `shrine` (≤ 1 KB): pot, goal, next blessing, last and top offerings, milestones. */
const shrineShape = exact({
  gold: whole,
  size: whole,
  goal: whole,
  next: bonusId,
  waiting: bool,
  silent: bool,
  blessing: optNull(bonusId),
  recent: list(offerRow, 3),
  top: list(offerRow, 3),
  blessings: whole,
  milestone: whole,
  milestone_next: optNull(whole),
  devoto_at: opt(whole),
});

// ---- the channel's ranking (app add-chat-game-channel-ranking §7, tasks §9.1) ----

/** The largest `ranking` frame the relay takes (the app measures ≤ 6.6 KB at its biggest). */
export const RANKING_MAX_BYTES = Math.floor(7.2 * 1024);
const RANK_ROWS = 20;
const RANK_WEEKS = 4;
const RANK_NAME = 25;
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : no());
// The app does not cap hero names: a longer one is cut to 25 letters, never the whole frame lost.
const rankName = (v) => (typeof v === 'string' && !CONTROL.test(v) ? [...v].slice(0, RANK_NAME).join('') : no());
const heroIdOf = (v) => (isHeroId(v) ? v : no());
/** `[hero_id, name, class, level, value]`. */
const rankRow = (v) =>
  Array.isArray(v) && v.length === 5 ? [heroIdOf(v[0]), rankName(v[1]), id(v[2]), count(v[3]), count(v[4])] : no();
/** `[hero_id, name, class, value]` (a past week's top 3). */
const pastRow = (v) =>
  Array.isArray(v) && v.length === 4 ? [heroIdOf(v[0]), rankName(v[1]), id(v[2]), count(v[3])] : no();
/** `[position, value, gap, step]` (the step is new in 0.1.104; 3 elements still read). */
const place = (v) => (Array.isArray(v) && (v.length === 3 || v.length === 4) ? [...v.map(count), 0].slice(0, 4) : no());
const rankOf = shape({ week: opt(place), season: opt(place), record: opt(place), hidden: opt(bool) });

const rankingShape = (v) => {
  if (!plain(v) || v.kind !== 'ranking') no();
  const boards = v.boards;
  if (!plain(boards)) no();
  return {
    season: count(v.season),
    week: text(10)(v.week),
    week_start_ms: count(v.week_start_ms ?? 0),
    week_turns: v.week_turns === undefined ? 'first_live_after_monday' : id(v.week_turns),
    boards: {
      week: list(rankRow, RANK_ROWS)(boards.week ?? []),
      season: list(rankRow, RANK_ROWS)(boards.season ?? []),
      record: list(rankRow, RANK_ROWS)(boards.record ?? []),
    },
    last_weeks: list(
      (w) => {
        if (!plain(w)) no();
        return { week: text(10)(w.week), top: list(pastRow, 3)(w.top) };
      },
      RANK_WEEKS,
    )(v.last_weeks ?? []),
  };
};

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
  // Aprimorar +1..+5 (app add-item-enhancement): the level and what the next one costs (null at +5).
  plus: opt(num),
  plus_next_stones: optNull(num),
  plus_next_essence: optNull(num),
  // Item grades (app add-item-grades): "S" | "SS" | "SSS", null without one. Apps 0.1.101–0.1.103
  // send the chat's "[S]": read as "S". Anything else is dropped to null, never the whole hero
  // (a rejected hero froze its page on the last snapshot).
  grade: (v) => {
    if (v === undefined) return undefined;
    const g = typeof v === 'string' ? v.replace(/^\[(S{1,3})\]$/, '$1') : null;
    return g === 'S' || g === 'SS' || g === 'SSS' ? g : null;
  },
  // The class a raid piece or charm is for (add-raid-class-sets: the page's Refundir); else null.
  set_class: optNull(id),
  // The raid a raid piece or charm comes from (Fusão, app 0.1.105); absent on other items.
  raid: opt(num),
});

const attribute = shape({ points: opt(num), next_cost: optNull(num), cap: opt(num) });
const ATTRS = ['for', 'vit', 'def', 'agi', 'sorte', 'sab'];

const account = (v) => {
  if (!plain(v) || !isPlatform(v.platform) || !isUserId(v.user_id)) no();
  const out = { platform: v.platform, user_id: v.user_id };
  if (v.name !== undefined) out.name = text(NAME)(v.name);
  return out;
};

// ---- Conquistas (app add-chat-game-achievements §7, 0.1.105) ----

const ACH_MOST = 80;
const FRAMES = ['bronze', 'prata', 'ouro', 'cristal', 'platina', 'diamante'];
const frameId = (v) => (FRAMES.includes(v) ? v : no());
/** A worn title or frame: an id, or "" for none. */
const idOrNone = (v) => (v === '' ? '' : id(v));
/** `[tier, value, day]`, or `[tier, value]` on a compact hero: whole numbers ≥ 0. */
const achEntry = (v) => (Array.isArray(v) && (v.length === 2 || v.length === 3) ? v.map(count) : no());
/** Sparse: only the achievements earned or with progress (a missing id is tier 0 on the page). */
const achList = (v) => {
  if (!plain(v)) no();
  const keys = Object.keys(v);
  if (keys.length > ACH_MOST) no();
  const out = {};
  for (const k of keys) out[id(k)] = achEntry(v[k]);
  return out;
};
const achShape = shape({
  v: opt((v) => (typeof v === 'string' && /^[0-9a-f]{8}$/.test(v) ? v : no())),
  n: opt(count),
  of: opt(count),
  tiers: opt(count),
  title: opt(idOrNone),
  title_pt: optNull(text(NAME)),
  title_en: optNull(text(NAME)),
  frame: opt((v) => (v === '' ? '' : frameId(v))),
  frames: opt(list(frameId, FRAMES.length)),
  next_frame: optNull(frameId),
  next_frame_in: optNull(count),
  titles: opt(list(id, ACH_MOST)),
  a: opt(achList),
  new: opt(list(id, 8)),
});
/** A strange `ach` is dropped, never the whole hero (a rejected hero froze its page, 0.1.101–0.1.103). */
const soft = (f) => (v) => {
  if (v === undefined) return undefined;
  try {
    return f(v);
  } catch (error) {
    if (error instanceof Bad) return undefined;
    throw error;
  }
};

// ---- Fusão (app 0.1.105): 5 pieces of one grade -> 1 of the next ----

const gradeId = (v) => (v === 'S' || v === 'SS' || v === 'SSS' ? v : no());
const fusionRecipe = shape({
  raid: num,
  grade_in: gradeId,
  grade_out: gradeId,
  rarity: id,
  pieces: num,
  gold: num,
  essence: num,
  same_slot: bool,
});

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
  // Pedras de Afinação (enhancement) and the raid's currency and counter (add-chat-game-raid,
  // add-item-grades): flat numbers.
  stones: opt(num),
  raid_lumes: opt(num),
  raid_stones: opt(num),
  raid_pity: opt(num),
  // The raid cosmetics the hero bought (fita_do_canal, centopeia_calada).
  raid_cosmetics: opt(list(id, 16)),
  // Free Refundir left (add-raid-class-sets).
  bell_recasts_free: opt(num),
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
  // Loja Estilo (app 0.1.105): the page shows its tab only when this is here; a strange one is
  // dropped alone. The Essência cap and the Santuário's numbers are flat.
  style: soft(styleShape),
  essence_cap: soft(whole),
  essence_lost_live: soft(whole),
  shrine_offered: soft(whole),
  devoto: soft(bool),
  // The hero's place on the channel's ranking (app add-chat-game-channel-ranking §7.2).
  rank: opt((v) => rankOf(v)),
  // Conquistas (app 0.1.105): the page shows its tab only when this is here.
  ach: soft(achShape),
  // Fusão (app 0.1.105): the recipes that are on; the page shows the mode only when this is here.
  fusion: soft(list(fusionRecipe, 4)),
});

const coresCost = shape({ tier: num, amount: num });

const raidOffer = shape({
  id,
  name_pt: opt(text(NAME)),
  name_en: opt(text(NAME)),
  cost: num,
  kind: opt((v) => (['piece', 'charm', 'stone', 'cosmetic'].includes(v) ? v : no())),
  // Each class's piece or charm (add-raid-class-sets): {samurai: {id, name_pt, name_en, icon}, ...}.
  by_class: optNull((v) => {
    if (!plain(v) || Object.keys(v).length > 8) no();
    const out = {};
    for (const k of Object.keys(v)) {
      out[id(k)] = shape({
        id,
        name_pt: opt(text(NAME)),
        name_en: opt(text(NAME)),
        icon: opt((x) => (typeof x === 'string' && /^[a-z0-9_]{1,48}\.png$/.test(x) ? x : no())),
      })(v[k]);
    }
    return out;
  }),
});
const raidVote = shape({ seconds_left: opt(num), joined: opt(num), needed: opt(num) });
const raidState = shape({
  raid: opt(id),
  stage: opt(num),
  wave: opt(id),
  elapsed_s: opt(num),
  seconds_left: opt(num),
  boss_phase: opt(num),
  comeback: opt(bool),
  boss_hp: opt(num),
  boss_max_hp: opt(num),
  enrage_level: opt(num),
  final_toll: opt(bool),
  larvae_alive: opt(num),
  entrants: opt(num),
  visitors: opt(num),
});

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
  // "Bônus da trupe" (app add-chat-game-group-bonus): seconds left of each, 0 = off.
  bonus_fury_s: opt(num),
  bonus_wall_s: opt(num),
  bonus_breath_s: opt(num),
  // The raid (app add-chat-game-raid): the vote while it is open, the raid while it runs.
  raid_vote: optNull(raidVote),
  raid: optNull(raidState),
  // What the Lumes exchange sells (fixed costs; page action raid_exchange).
  raid_exchange: opt(list(raidOffer, 16)),
  // Conquistas: how many of this season's heroes have each, whole percents (dropped if strange).
  ach_pct: soft(orNull((v) => {
    const out = numbers(ACH_MOST)(v);
    for (const x of Object.values(out)) if (x < 0 || x > 100) no();
    return out;
  })),
  // Loja Estilo's pieces and the Santuário card (app 0.1.105; each dropped alone if strange).
  style_catalog: soft(list(styleDef, STYLE_MOST)),
  shrine: soft(orNull(shrineShape)),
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
  // Loja Estilo (mode "style"): the piece and its price fingerprint, sent back with style_buy.
  item: opt(id),
  fp: opt(fp),
  expires_in_ms: opt(num),
  mode: opt(id),
  // Refundir (add-raid-class-sets): the class it goes to and whether it is one of the free ones.
  class: opt(id),
  essence_cost: opt(num),
  cores_cost: optNull(coresCost),
  essence_gain: opt(num),
  cores_gain: opt(num),
  gold_cost: opt(num),
  stones_cost: opt(num),
  stones_gain: opt(num),
  lumes_cost: opt(num),
  lumes_gain: opt(num),
  /** How many bag items a recycle_bulk or recycle_many takes (0 for other modes). */
  bulk_count: opt(num),
  /** The exchange's offer id (raid_exchange) and a cosmetic it gives, if any. */
  offer: opt(id),
  /** A warning the page must show before confirming, e.g. `grade_lost` (inherit from a graded item). */
  warning: optNull(id),
  result: optNull(item),
  source: optNull(item),
  target: optNull(item),
  /** Fusão: the bag items the fuse uses up (with their numbers). */
  used: optNull(list(item, 9)),
  needs_typed: optNull(text(32)),
  balance_after: optNull(shape({ essence: opt(num), cores: opt(list(num, 3)), stones: opt(num), raid_lumes: opt(num), gold: opt(num) })),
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
/** The channel's `ranking` frame (without `kind`), or null. */
export const cleanRanking = checked(rankingShape);
