// The hero shape the relay keeps (shape.js cleanHero).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanHero } from '../src/lume/shape.js';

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
