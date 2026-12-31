// Page actions the relay lets through to the app (hub.js isAction).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAction } from '../src/lume/hub.js';

test('bulk recycle: only Comum or Incomum, nothing else', () => {
  const ask = (upto) => ({ type: 'forge_quote', ask: { mode: 'recycle_bulk', upto } });
  assert.equal(isAction(ask('common')), true);
  assert.equal(isAction(ask('uncommon')), true);
  for (const bad of ['rare', 'epic', 'legendary', '', undefined, 1, { x: 1 }]) {
    assert.equal(isAction(ask(bad)), false);
  }
});

test('recycle_many: 1..60 picked bag items, each with its fingerprint, no number twice', () => {
  const fp = '0011223344556677';
  const ask = (items) => ({ type: 'forge_quote', ask: { mode: 'recycle_many', items } });
  assert.equal(isAction(ask([{ bag: 1, fp }])), true);
  assert.equal(isAction(ask([{ bag: 3, fp }, { bag: 17, fp: 'aabbccddeeff0011' }])), true);
  const full = Array.from({ length: 60 }, (_, i) => ({ bag: i + 1, fp }));
  assert.equal(isAction(ask(full)), true);
  for (const bad of [
    [],
    undefined,
    'all',
    { bag: 1, fp },
    [...full, { bag: 61, fp }],
    [{ bag: 1, fp }, { bag: 1, fp }],
    [{ bag: 0, fp }],
    [{ bag: 61, fp }],
    [{ bag: 1.5, fp }],
    [{ bag: '1', fp }],
    [{ bag: 1, fp: 'XYZ' }],
    [{ bag: 1 }],
    [null],
  ]) {
    assert.equal(isAction(ask(bad)), false, JSON.stringify(bad));
  }
});
