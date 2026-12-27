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
