#!/usr/bin/env node
// A stand-in for the streamer's app on the "Meu Lume" socket, for local testing (design §12).
//
//   npm run fake-app -- --relay http://localhost:8787 [--live false] [--sub dev-account]
//                       [--jwks .data/dev-jwks.json] [--env prod]
//
// It writes its own dev public key to --jwks (the relay must run with LUME_DEV=1 and
// LUME_DEV_JWKS pointing at the same file), connects as a channel, sends
// test/lume-fixtures/channel.json and every hero-*.json, and answers actions with canned results.
// Commands on stdin:
//   claim <code> <platform> <user_id>   as if the viewer typed `!painel <code>` in chat
//   live on|off                         open / close the live (live_open)
//   panel on|off, game on|off           the other switches
//   revoke <platform> <user_id>         as if they typed `!painel sair`
//   sessions <platform> <user_id>       list sessions (MCP chat_game_panel_sessions)
//   ban <hero_id> | delete <hero_id>    hero_gone
//   season <n>                          new season
//   heroes                              send every hero again
//   drop                                close the socket (pages see "offline"); reconnects in 2 s
//   quit
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .reduce((pairs, arg, i, all) => (arg.startsWith('--') ? [...pairs, [arg.slice(2), all[i + 1] ?? '']] : pairs), []),
);
const relay = (args.relay || 'http://localhost:8787').replace(/\/$/, '');
const sub = args.sub || 'dev-account';
const env = args.env || 'prod';
const jwksPath = args.jwks || '.data/dev-jwks.json';
const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'lume-fixtures');

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const kid = `dev-${Date.now()}`;
mkdirSync(dirname(jwksPath), { recursive: true });
writeFileSync(jwksPath, JSON.stringify({ keys: [{ kid, x: publicKey.export({ format: 'jwk' }).x, purpose: 'access' }] }, null, 2));
console.log(`dev key ${kid} written to ${jwksPath}`);

function token() {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const iat = Math.floor(Date.now() / 1000);
  const head = enc({ alg: 'EdDSA', typ: 'at+jwt', kid });
  const body = enc({
    iss: 'ezs-accounts',
    aud: ['ezs-api', 'ezs-gateway', 'ezs-relay'],
    sub,
    did: '00000000-0000-4000-8000-00000000dev1',
    env,
    iat,
    exp: iat + 900,
  });
  return `${head}.${body}.${sign(null, Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
}

const read = (name) => JSON.parse(readFileSync(join(fixtures, name), 'utf8'));
const status = { ...read('channel.json'), live_open: args.live !== 'false' };
const heroes = readdirSync(fixtures)
  .filter((f) => /^hero-.*\.json$/.test(f))
  .map(read);

let socket = null;
let timers = [];
let reqs = 0;

const send = (frame) => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify(frame));
const sendHeroes = () => {
  for (const hero of heroes) send({ kind: 'hero', hero: { ...hero, rev: Date.now() } });
};

/** Canned answers, as the real app would give them. */
function answer(frame) {
  const reply = (fields) => send({ kind: 'action_result', id: frame.id, rev: Date.now(), quote: null, ...fields });
  if (!status.live_open) {
    return reply({ ok: false, code: 'live_closed', text_pt: 'A live não está aberta no momento.', text_en: "The live isn't open right now." });
  }
  const a = frame.action;
  if (a.type === 'up') {
    const text = a.buy.map((b) => `+${b.qty} ${b.attr.toUpperCase()}`).join(' ');
    return reply({ ok: true, text_pt: `${text} · sobra 100 ouro`, text_en: `${text} · 100 gold left` });
  }
  if (a.type === 'forge_quote') {
    return reply({
      ok: true,
      text_pt: 'Cotação pronta.',
      text_en: 'Quote ready.',
      quote: {
        quote_id: `q_${Math.random().toString(16).slice(2, 10)}`,
        expires_in_ms: 120000,
        mode: a.ask.mode,
        essence_cost: 0,
        cores_cost: null,
        essence_gain: 20,
        cores_gain: 0,
        result: null,
        source: heroes[0]?.bag?.[0] ?? null,
        target: null,
        needs_typed: null,
        balance_after: { essence: 256, cores: [0, 0, 0] },
      },
    });
  }
  if (a.type === 'forge_confirm') return reply({ ok: true, text_pt: 'Feito.', text_en: 'Done.' });
  if (a.type === 'class') return reply({ ok: true, text_pt: `Agora ${a.class}.`, text_en: `Now ${a.class}.` });
  return reply({ ok: false, code: 'changed', text_pt: 'Seu herói mudou: nada foi feito. Peça de novo.', text_en: 'Your hero changed: nothing was done. Ask again.' });
}

function connect() {
  const url = `${relay.replace(/^http/, 'ws')}/lume/v1/app`;
  socket = new WebSocket(url, { headers: { Authorization: `Bearer ${token()}`, 'X-EZS-App-Version': '0.1.98' } });
  socket.on('unexpected-response', (_, res) => console.log(`refused: HTTP ${res.statusCode}`));
  socket.on('open', () => {
    console.log(`connected to ${url}`);
    timers = [
      setInterval(() => send({ kind: 'auth', token: token() }), 10 * 60 * 1000),
      setInterval(() => send({ kind: 'ping' }), 30 * 1000),
    ];
  });
  socket.on('message', (data) => {
    const frame = JSON.parse(data.toString());
    if (frame.kind === 'ping') return;
    console.log('<', JSON.stringify(frame));
    if (frame.kind === 'hello') {
      send(status);
      sendHeroes();
    }
    if (frame.kind === 'action') answer(frame);
  });
  socket.on('close', (code) => {
    for (const t of timers) clearInterval(t);
    console.log(`closed ${code}; reconnecting in 2 s`);
    setTimeout(connect, 2000);
  });
  socket.on('error', () => {});
}

connect();

createInterface({ input: process.stdin }).on('line', (line) => {
  const [cmd, a, b, c] = line.trim().split(/\s+/);
  const req = `r${(reqs += 1)}`;
  if (cmd === 'claim') send({ kind: 'claim', req, code: a, platform: b, user_id: c, name: c });
  else if (['live', 'panel', 'game'].includes(cmd)) {
    status[{ live: 'live_open', panel: 'panel_on', game: 'game_on' }[cmd]] = a === 'on';
    send(status);
  } else if (cmd === 'revoke') send({ kind: 'revoke', req, accounts: [{ platform: a, user_id: b }] });
  else if (cmd === 'sessions') send({ kind: 'sessions_query', req, accounts: [{ platform: a, user_id: b }] });
  else if (cmd === 'ban') send({ kind: 'hero_gone', hero_id: a, reason: 'banned' });
  else if (cmd === 'delete') send({ kind: 'hero_gone', hero_id: a, reason: 'deleted' });
  else if (cmd === 'season') send({ kind: 'season', season: Number(a) });
  else if (cmd === 'heroes') sendHeroes();
  else if (cmd === 'drop') socket.close();
  else if (cmd === 'quit') process.exit(0);
  else console.log('commands: claim <code> <platform> <id> | live on|off | panel on|off | game on|off | revoke <p> <id> | sessions <p> <id> | ban <hero> | delete <hero> | season <n> | heroes | drop | quit');
});
