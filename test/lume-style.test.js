// Loja Estilo and the Santuário (app add-gold-essence-sinks §9, 0.1.105): the hero's style, the
// channel's style_catalog and shrine, and the style_* page actions, each checked field by field;
// a strange block is dropped alone, never the whole hero or channel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanChannel, cleanHero, cleanResult } from '../src/lume/shape.js';
import { isAction } from '../src/lume/hub.js';

const hero = (extra = {}) => ({
  hero_id: 'h-1',
  season: 1,
  rev: 5,
  accounts: [{ platform: 'twitch', user_id: '40213377', name: 'ana' }],
  attributes: { vit: { points: 70, next_cost: 431, cap: 85 } },
  ...extra,
});

// As the app sends it (style_cmd.rs style_json / panel_fields).
const STYLE = {
  owned: ['title_lamina_firme', 'color_jade', 'skin_lanternas_ninja', 'title_noite_das_lanternas'],
  worn: { title: 'title_lamina_firme', name_color: 'color_jade', frame: null, trail: null, style_aura: null, skins: ['skin_lanternas_ninja'] },
  skin_now: 'skin_lanternas_ninja',
};

test('hero.style kept as sent with the Essência cap and the Santuário numbers; missing stays missing (old app -> no tab)', () => {
  const h = cleanHero(hero({ style: STYLE, essence_cap: 8000, essence_lost_live: 12, shrine_offered: 38000, devoto: false }));
  assert.deepEqual(h.style, STYLE);
  assert.equal(h.essence_cap, 8000);
  assert.equal(h.shrine_offered, 38000);
  assert.equal(h.devoto, false);
  const old = cleanHero(hero());
  assert.equal('style' in old, false);
  assert.equal('essence_cap' in old, false);
});

test('a strange hero.style or cap is dropped alone, never the whole hero', () => {
  for (const bad of [
    'x',
    [],
    { ...STYLE, owned: ['<b>'] },
    { ...STYLE, owned: Array.from({ length: 65 }, (_, i) => `t${i}`) },
    { ...STYLE, owned: undefined },
    { ...STYLE, worn: { ...STYLE.worn, title: 3 } },
    { ...STYLE, worn: { ...STYLE.worn, skins: 'skin' } },
    { ...STYLE, skin_now: '__proto__' },
  ]) {
    const h = cleanHero(hero({ style: bad }));
    assert.ok(h, JSON.stringify(bad).slice(0, 80));
    assert.equal('style' in h, false, JSON.stringify(bad).slice(0, 80));
    assert.equal(h.attributes.vit.points, 70);
  }
  for (const [k, v] of [['essence_cap', -1], ['essence_cap', '8000'], ['shrine_offered', 1.5], ['devoto', 'yes']]) {
    const h = cleanHero(hero({ [k]: v }));
    assert.ok(h, k);
    assert.equal(k in h, false, `${k}=${JSON.stringify(v)}`);
  }
  // Unknown style fields never pass (not even numbers: no money price).
  const h = cleanHero(hero({ style: { ...STYLE, price_brl: 990, worn: { ...STYLE.worn, cents: 1 } } }));
  assert.equal('price_brl' in h.style, false);
  assert.equal('cents' in h.style.worn, false);
});

const CATALOG = [
  { id: 'title_lamina_firme', kind: 'title', tier: 1, gold: 40000, essence: 2000, name_pt: 'Lâmina Firme', name_en: 'Steady Blade' },
  { id: 'color_jade', kind: 'name_color', tier: 1, gold: 40000, essence: 2000, name_pt: 'Jade', name_en: 'Jade', color: '#5be08a' },
  { id: 'color_brasa_viva', kind: 'name_color', tier: 2, gold: 120000, essence: 6000, name_pt: 'Brasa Viva', name_en: 'Live Ember', gradient: ['#ff9a3c', '#ffd166', '#ff5a3c'] },
  { id: 'trail_folhas_de_bordo', kind: 'trail', tier: 2, gold: 120000, essence: 6000, name_pt: 'Folhas de Bordo', name_en: 'Maple Leaves', motif: 'maple' },
  { id: 'skin_lanternas_ninja', kind: 'skin', tier: 3, gold: 300000, essence: 7500, name_pt: 'Noite das Lanternas', name_en: 'Lantern Night', motif: 'lanternas', class: 'ninja', gives: 'title_noite_das_lanternas' },
  { id: 'skin_lanternas_fudeshi', kind: 'skin', tier: 3, gold: 300000, essence: 7500, name_pt: 'Noite das Lanternas', name_en: 'Lantern Night', motif: 'lanternas', class: 'fudeshi', min_level: 75, gives: 'title_noite_das_lanternas' },
  { id: 'title_noite_das_lanternas', kind: 'title', tier: 3, gold: 300000, essence: 7500, name_pt: 'Noite das Lanternas', name_en: 'Lantern Night', sold: false },
];
const SHRINE = {
  gold: 12400, size: 20000, goal: 2, next: 'wall', waiting: false, silent: false, blessing: 'breath',
  recent: [{ hero: 'Kenji', gold: 5000 }, { hero: 'Ana', gold: 900 }], top: [{ hero: 'Rin', gold: 38000 }],
  blessings: 7, milestone: 0, milestone_next: 10, devoto_at: 100000,
};

test('channel style_catalog and shrine kept as sent; missing stays missing', () => {
  const c = cleanChannel({ proto: 1, style_catalog: CATALOG, shrine: SHRINE });
  assert.deepEqual(c.style_catalog, CATALOG);
  assert.deepEqual(c.shrine, SHRINE);
  const old = cleanChannel({ proto: 1 });
  assert.equal('style_catalog' in old, false);
  assert.equal('shrine' in old, false);
  assert.equal(cleanChannel({ proto: 1, shrine: null }).shrine, null);
});

test('a strange catalogue or shrine is dropped alone; never a money price', () => {
  for (const bad of [
    'x',
    [{ ...CATALOG[0], tier: 4 }],
    [{ ...CATALOG[0], kind: 'hat' }],
    [{ ...CATALOG[0], gold: -1 }],
    [{ ...CATALOG[0], gold: '40000' }],
    [{ ...CATALOG[1], color: 'red' }],
    [{ ...CATALOG[2], gradient: ['#ffffff'] }],
    [{ ...CATALOG[0], name_pt: '<b>\u0007' }],
    [{ ...CATALOG[0], id: '<script>' }],
    [{ ...CATALOG[0], sold: 'yes' }],
    Array.from({ length: 65 }, () => CATALOG[0]),
  ]) {
    const c = cleanChannel({ proto: 1, style_catalog: bad, season: 3 });
    assert.ok(c, JSON.stringify(bad).slice(0, 80));
    assert.equal('style_catalog' in c, false, JSON.stringify(bad).slice(0, 80));
    assert.equal(c.season, 3);
  }
  // Unknown numbers in a piece are dropped (exact): no cents next to the gold price.
  const c = cleanChannel({ proto: 1, style_catalog: [{ ...CATALOG[0], brl_cents: 990, usd_cents: 199 }] });
  assert.deepEqual(c.style_catalog, [CATALOG[0]]);
  for (const bad of [
    'x',
    { ...SHRINE, next: 'gold' },
    { ...SHRINE, blessing: 'x' },
    { ...SHRINE, gold: -5 },
    { ...SHRINE, recent: [{ hero: 'a\u0007', gold: 1 }] },
    { ...SHRINE, recent: [1, 2, 3, 4].map(() => ({ hero: 'a', gold: 1 })) },
    { ...SHRINE, top: 'Rin' },
    { ...SHRINE, waiting: 'no' },
  ]) {
    const ch = cleanChannel({ proto: 1, shrine: bad, season: 3 });
    assert.ok(ch, JSON.stringify(bad).slice(0, 80));
    assert.equal('shrine' in ch, false, JSON.stringify(bad).slice(0, 80));
    assert.equal(ch.season, 3);
  }
  // A long hero name is cut to 24 letters, the card kept.
  const long = cleanChannel({ proto: 1, shrine: { ...SHRINE, top: [{ hero: 'x'.repeat(40), gold: 1 }] } });
  assert.equal(long.shrine.top[0].hero, 'x'.repeat(24));
});

test('style_* page actions: catalogue ids, a 16-hex fingerprint, a known kind', () => {
  const fp = '0123456789abcdef';
  for (const ok of [
    { type: 'style_quote', item: 'color_jade' },
    { type: 'style_buy', item: 'color_jade', fp },
    { type: 'style_buy', item: 'color_jade', fp, wear: false },
    { type: 'style_wear', item: 'title_lamina_firme' },
    { type: 'style_off', kind: 'style_aura' },
    { type: 'style_off', kind: 'skin' },
  ]) {
    assert.equal(isAction(ok), true, JSON.stringify(ok));
  }
  for (const bad of [
    { type: 'style_quote' },
    { type: 'style_quote', item: '<b>' },
    { type: 'style_quote', item: 'x'.repeat(49) },
    { type: 'style_quote', item: '__proto__' },
    { type: 'style_buy', item: 'color_jade' },
    { type: 'style_buy', item: 'color_jade', fp: 'XYZ' },
    { type: 'style_buy', item: 'color_jade', fp, wear: 'yes' },
    { type: 'style_wear', item: 3 },
    { type: 'style_off', kind: 'cor' },
    { type: 'style_off' },
  ]) {
    assert.equal(isAction(bad), false, JSON.stringify(bad));
  }
});

test('a style quote reaches the page with its item and fingerprint', () => {
  const r = cleanResult({
    ok: true, text_pt: 'Título Lâmina Firme: 40.000 ouro e 2.000 Essência.', text_en: 'x', rev: 3,
    quote: { mode: 'style', item: 'title_lamina_firme', gold: 40000, essence: 2000, have_gold: 90000, have_essence: 5000, fp: '0123456789abcdef' },
  });
  assert.deepEqual(r.quote, { mode: 'style', item: 'title_lamina_firme', fp: '0123456789abcdef', gold: 40000, essence: 2000, have_gold: 90000, have_essence: 5000 });
  assert.equal(cleanResult({ ok: true, quote: { mode: 'style', fp: 'nothex' } }), null);
});
