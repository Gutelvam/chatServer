#!/usr/bin/env node
// A stand-in for a "Meu Lume" viewer page, for local testing (design §12).
//
//   npm run fake-page -- --viewer twitch/40213377 [--relay http://localhost:8787] [--unlock]
//                        [--action '{"type":"up","buy":[{"attr":"for","qty":1}]}'] [--channel <key>]
//                        [--origin http://localhost:4321] [--jar .data/fake-page.cookie]
//
// Prints the page data and every push. --unlock runs the code flow (type the printed
// `claim <code> ...` line into fake-app) and keeps the session cookie in --jar for later runs.
// --action posts one action to the first channel (or --channel) for this viewer's hero there.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import WebSocket from 'ws';

const argv = process.argv.slice(2);
const args = {};
for (let i = 0; i < argv.length; i += 1) {
  if (!argv[i].startsWith('--')) continue;
  const next = argv[i + 1];
  args[argv[i].slice(2)] = next && !next.startsWith('--') ? next : 'true';
}
const relay = (args.relay || 'http://localhost:8787').replace(/\/$/, '');
const origin = args.origin || 'http://localhost:4321';
const jar = args.jar || '.data/fake-page.cookie';
const [platform, ...rest] = (args.viewer || 'twitch/40213377').split('/');
const userId = rest.join('/');

let cookie = existsSync(jar) ? readFileSync(jar, 'utf8').trim() : '';
const saveCookie = (setCookies) => {
  for (const c of setCookies) {
    const [pair] = c.split(';');
    if (!pair.startsWith('ezs_lume=')) continue;
    cookie = /Max-Age=0/.test(c) ? '' : pair;
    mkdirSync(dirname(jar), { recursive: true });
    writeFileSync(jar, cookie);
  }
};

async function call(method, path, { body, extraCookie } = {}) {
  const headers = { Origin: origin, 'X-Lume': '1' };
  const cookies = [cookie, extraCookie].filter(Boolean).join('; ');
  if (cookies) headers.Cookie = cookies;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${relay}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  saveCookie(res.headers.getSetCookie());
  return { status: res.status, body: await res.json(), cookies: res.headers.getSetCookie() };
}

if (args.unlock) {
  const started = await call('POST', '/lume/v1/unlock');
  if (started.status !== 200) {
    console.log('unlock refused', started.body);
    process.exit(1);
  }
  const pending = started.cookies.map((c) => c.split(';')[0]).find((c) => c.startsWith('ezs_lume_unlock='));
  console.log(`code ${started.body.code} — in fake-app type: claim ${started.body.code} ${platform} ${userId}`);
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const polled = await call('GET', '/lume/v1/unlock', { extraCookie: pending });
    if (polled.body.state === 'waiting') continue;
    console.log('unlock:', JSON.stringify(polled.body));
    break;
  }
}

const view = await call('GET', `/lume/v1/viewer/${platform}/${encodeURIComponent(userId)}`);
console.log('viewer:', JSON.stringify(view.body, null, 2));

if (args.action) {
  const target = view.body.channels.find((c) => !args.channel || c.channel === args.channel);
  if (!target?.hero) {
    console.log('no hero to act on');
  } else {
    const res = await call('POST', '/lume/v1/action', {
      body: { channel: target.channel, hero_id: target.hero.hero_id, rev: target.hero.rev, action: JSON.parse(args.action) },
    });
    console.log(`action: HTTP ${res.status}`, JSON.stringify(res.body));
  }
}

const url = `${relay.replace(/^http/, 'ws')}/lume/v1/socket?platform=${platform}&user_id=${encodeURIComponent(userId)}`;
const socket = new WebSocket(url, { headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}) } });
socket.on('unexpected-response', (_, res) => console.log(`socket refused: HTTP ${res.statusCode}`));
socket.on('message', (data) => {
  const frame = JSON.parse(data.toString());
  if (frame.kind !== 'ping') console.log('push:', JSON.stringify(frame));
});
socket.on('close', (code) => {
  console.log(`socket closed ${code}`);
  process.exit(0);
});
