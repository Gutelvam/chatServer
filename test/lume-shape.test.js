// The hero shape the relay keeps (shape.js cleanHero).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanChannel, cleanHero, cleanResult } from '../src/lume/shape.js';

const hero = (grade) => ({
  hero_id: 'h-1',
  season: 1,
  rev: 5,
  accounts: [{ platform: 'twitch', user_id: '40213377', name: 'ana' }],
  attributes: { vit: { points: 70, next_cost: 431, cap: 85 } },
  bag: [{ fp: '2d13c98716bd9973', slot: 'weapon', rarity: 'legendary', grade }],
});

test('grades: "S" kept, the chat\'s "[S]" read as "S", a strange one dropped, never the whole hero', () => {
  for (const [sent, kept] of [
    ['S', 'S'],
    ['SS', 'SS'],
    ['SSS', 'SSS'],
    ['[S]', 'S'],
    ['[SS]', 'SS'],
    ['[SSS]', 'SSS'],
    [null, null],
    ['[X]', null],
    ['SSSS', null],
    [3, null],
  ]) {
    const h = cleanHero(hero(sent));
    assert.ok(h, `hero kept with grade ${JSON.stringify(sent)}`);
    assert.equal(h.bag[0].grade, kept);
    assert.equal(h.attributes.vit.points, 70);
  }
  assert.equal('grade' in cleanHero(hero(undefined)).bag[0], false);
});

// Conquistas (app 0.1.105 achievements.rs hero_json): sparse `a`, compact heroes without days.
const ACH = {
  v: '89f64238', n: 3, of: 54, tiers: 4, title: 'records_1', title_pt: 'Recordista', title_en: 'Record Holder',
  frame: '', frames: [], next_frame: 'bronze', next_frame_in: 6, titles: ['records_1', 'centopeia_calada'],
  a: { first_light: [1, 0, 20450], level: [1, 18, 20451], omamori: [0, 4], bosses: [2, 143] },
  new: ['level'],
};

test('ach: kept as sent; a missing ach stays missing (app 0.1.104 -> no Conquistas tab)', () => {
  assert.deepEqual(cleanHero({ ...hero(null), ach: ACH }).ach, ACH);
  assert.equal('ach' in cleanHero(hero(null)), false);
});

test('ach: a strange one is dropped, never the whole hero', () => {
  for (const bad of [
    'x',
    [],
    { ...ACH, a: { level: [1, -1, 3] } },
    { ...ACH, a: { level: [1] } },
    { ...ACH, a: { level: [1, 2, 3, 4] } },
    { ...ACH, a: { '<b>': [1, 0] } },
    { ...ACH, a: Object.fromEntries(Array.from({ length: 81 }, (_, i) => [`a${i}`, [1, 0]])) },
    { ...ACH, frame: 'gold' },
    { ...ACH, frames: ['bronze', 'x'] },
    { ...ACH, title: '<script>' },
    { ...ACH, title_pt: 'a\u0007' },
    { ...ACH, new: Array.from({ length: 9 }, () => 'level') },
    { ...ACH, v: 'nothex!!' },
  ]) {
    const h = cleanHero({ ...hero(null), ach: bad });
    assert.ok(h, JSON.stringify(bad).slice(0, 80));
    assert.equal('ach' in h, false, JSON.stringify(bad).slice(0, 80));
    assert.equal(h.attributes.vit.points, 70);
  }
  // Unknown ach fields: only numbers and booleans pass (shape's rule); texts never.
  const h = cleanHero({ ...hero(null), ach: { ...ACH, extra: 1, html: '<b>' } });
  assert.equal(h.ach.extra, 1);
  assert.equal('html' in h.ach, false);
});

test('ach_pct on the channel: whole percents kept; a strange one dropped, never the channel', () => {
  assert.deepEqual(cleanChannel({ proto: 1, ach_pct: { level: 64, first_light: 100 } }).ach_pct, { level: 64, first_light: 100 });
  assert.equal('ach_pct' in cleanChannel({ proto: 1 }), false);
  for (const bad of ['x', { level: 101 }, { level: -1 }, { '<b>': 3 }, { level: '3' }]) {
    const c = cleanChannel({ proto: 1, ach_pct: bad });
    assert.ok(c, JSON.stringify(bad));
    assert.equal('ach_pct' in c, false, JSON.stringify(bad));
  }
});

// Fusão (app 0.1.105): hero.fusion lists the recipes that are on; raid pieces carry `raid`.
const FUSION = [{ raid: 1, grade_in: 'S', grade_out: 'SS', rarity: 'legendary', pieces: 5, gold: 10000, essence: 2000, same_slot: true }];

test('fusion: kept as sent; a missing fusion stays missing (older app -> no Fusão)', () => {
  const h = cleanHero({ ...hero('S'), fusion: FUSION });
  assert.deepEqual(h.fusion, FUSION);
  assert.equal('fusion' in cleanHero(hero('S')), false);
  assert.deepEqual(cleanHero({ ...hero('S'), fusion: [] }).fusion, []);
  const r = cleanHero({ ...hero('S'), bag: [{ fp: '2d13c98716bd9973', slot: 'helm', rarity: 'legendary', grade: 'S', raid: 1 }] });
  assert.equal(r.bag[0].raid, 1);
});

test('fusion: a strange one is dropped, never the whole hero', () => {
  const f = FUSION[0];
  for (const bad of [
    'x',
    {},
    [{ ...f, grade_in: 'A' }],
    [{ ...f, grade_out: '[SS]' }],
    [{ ...f, rarity: '<b>' }],
    [{ ...f, gold: '10000' }],
    [{ ...f, same_slot: 1 }],
    [{ ...f, raid: undefined }],
    [{ ...f, pieces: undefined }],
    Array.from({ length: 5 }, () => f),
  ]) {
    const h = cleanHero({ ...hero('S'), fusion: bad });
    assert.ok(h, JSON.stringify(bad).slice(0, 80));
    assert.equal('fusion' in h, false, JSON.stringify(bad).slice(0, 80));
    assert.equal(h.attributes.vit.points, 70);
  }
});

test('fusion quote: gold_cost, used (<= 9) and balance_after.gold kept', () => {
  const piece = { number: 2, fp: '2d13c98716bd9973', slot: 'helm', rarity: 'legendary', grade: 'S', raid: 1 };
  const quote = {
    quote_id: 'q_1', mode: 'fuse', essence_cost: 2000, gold_cost: 10000, stones_gain: 3, bulk_count: 4,
    result: { ...piece, grade: 'SS' }, target: piece, used: [piece, piece, piece, piece], needs_typed: 'FUNDIR',
    balance_after: { essence: 1, stones: 2, gold: 3, cores: [0, 0, 0] },
  };
  const r = cleanResult({ ok: true, quote });
  assert.deepEqual(r.quote, quote);
  assert.equal(cleanResult({ ok: true, quote: { ...quote, used: Array.from({ length: 10 }, () => piece) } }), null);
  assert.equal(cleanResult({ ok: true, quote: { ...quote, gold_cost: 'x' } }), null);
});
