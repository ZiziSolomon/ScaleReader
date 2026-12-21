import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server.mjs';

let app, base, clock;

async function start(options = {}) {
  clock = { t: 1_000_000 };
  app = createApp({ now: () => clock.t, ...options });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
}
beforeEach(() => start());
afterEach(async () => {
  app.server.closeAllConnections();
  await new Promise((r) => app.server.close(r));
});

const post = (path, body, headers = {}) => fetch(base + path, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});
const newRoom = async () => (await post('/api/room', {})).json();
const reading = (room, body) => post(`/api/room/${room.code}/reading`, body, { authorization: `Bearer ${room.token}` });

/** Open an SSE stream; returns { next(event) -> data, close() }. */
async function listen(code) {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/room/${code}/events`, { signal: ctrl.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const queue = [];
  let ended = false;
  async function pull() {
    const { value, done } = await reader.read();
    if (done) { ended = true; return; }
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const ev = /^event: (.+)$/m.exec(block), data = /^data: (.+)$/m.exec(block);
      if (ev) queue.push({ event: ev[1], data: JSON.parse(data[1]) });
    }
  }
  return {
    async next(event) {
      for (;;) {
        const k = queue.findIndex((q) => q.event === event);
        if (k >= 0) return queue.splice(k, 1)[0].data;
        if (ended) return null;
        await pull();
      }
    },
    async ended() { while (!ended) await pull(); return true; },
    close() { ctrl.abort(); },
  };
}

test('creating a room gives a readable code and a token', async () => {
  const res = await post('/api/room', {});
  assert.equal(res.status, 201);
  const room = await res.json();
  assert.match(room.code, /^[A-HJKMNP-Z2-9]{6}$/);
  assert.ok(room.token.length >= 20);
  assert.equal((await fetch(`${base}/api/room/${room.code}`)).status, 200);
  assert.equal((await fetch(`${base}/api/room/${room.code.toLowerCase()}`)).status, 200, 'codes are case-insensitive');
  assert.equal((await fetch(`${base}/api/room/ABCDEF`)).status, 404);
});

test('only the phone holding the token can publish', async () => {
  const room = await newRoom();
  const body = { state: 'stable', text: '1.234' };
  assert.equal((await post(`/api/room/${room.code}/reading`, body)).status, 403);
  assert.equal((await post(`/api/room/${room.code}/reading`, body, { authorization: 'Bearer nope' })).status, 403);
  const ok = await reading(room, body);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { viewers: 0, steadyMs: 800 });
});

test('readings are validated', async () => {
  const room = await newRoom();
  assert.equal((await reading(room, { state: 'weird', text: '1' })).status, 400);
  assert.equal((await reading(room, { state: 'stable', text: '<b>1</b>' })).status, 400);
  assert.equal((await reading(room, { state: 'stable', text: '1', crop: 'data:text/html;base64,AAAA' })).status, 400);
  assert.equal((await reading(room, { state: 'unreadable', text: null })).status, 200);
  const huge = 'data:image/jpeg;base64,' + 'A'.repeat(70 * 1024);
  assert.equal((await reading(room, { state: 'stable', text: '1', crop: huge })).status, 413);
});

test('a laptop receives readings live, and the phone learns it is watched', async () => {
  const room = await newRoom();
  const sse = await listen(room.code);
  const res = await reading(room, { state: 'changing', text: '0.512' });
  assert.deepEqual(await res.json(), { viewers: 1, steadyMs: 800 });
  const got = await sse.next('reading');
  assert.equal(got.text, '0.512');
  assert.equal(got.value, 0.512);
  assert.equal(got.state, 'changing');
  await reading(room, { state: 'stable', text: '0.512', crop: 'data:image/jpeg;base64,/9j/AA==' });
  assert.equal((await sse.next('reading')).state, 'stable');
  assert.equal((await sse.next('crop')).crop, 'data:image/jpeg;base64,/9j/AA==');
  sse.close();
});

test('a laptop that joins late gets the latest reading, with its age', async () => {
  const room = await newRoom();
  await reading(room, { state: 'stable', text: '7.000' });
  clock.t += 5000;
  const sse = await listen(room.code);
  const got = await sse.next('reading');
  assert.equal(got.text, '7.000');
  assert.equal(got.age, 5000);
  sse.close();
});

test('a reloading phone keeps its code', async () => {
  const room = await newRoom();
  const again = await (await post('/api/room', { code: room.code, token: room.token })).json();
  assert.equal(again.code, room.code);
  const other = await (await post('/api/room', { code: room.code, token: 'wrong' })).json();
  assert.notEqual(other.code, room.code);
});

test('after a server restart the phone gets its old code back', async () => {
  const room = await newRoom();
  app.server.closeAllConnections();
  await new Promise((r) => app.server.close(r));
  await start();                                   // a fresh server knows no rooms
  const res = await post('/api/room', { code: room.code, token: room.token });
  const again = await res.json();
  assert.equal(again.code, room.code);
  assert.equal((await reading(again, { state: 'stable', text: '1.000' })).status, 200);
});

test('a code someone else holds is not handed over', async () => {
  const room = await newRoom();
  const other = { code: room.code, token: 'x'.repeat(32) };
  const got = await (await post('/api/room', other)).json();
  assert.notEqual(got.code, room.code);
});

test('a malformed code or token just gets a new room', async () => {
  const got = await (await post('/api/room', { code: '../../x', token: 'short' })).json();
  assert.match(got.code, /^[A-HJKMNP-Z2-9]{6}$/);
});

test('phones are rate limited per room', async () => {
  await app.server.close();
  app.server.closeAllConnections();
  await start({ ratePerSec: 3 });
  const room = await newRoom();
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await reading(room, { state: 'stable', text: '1' })).status);
  assert.deepEqual(codes, [200, 200, 200, 429]);
  clock.t += 1000;
  assert.equal((await reading(room, { state: 'stable', text: '1' })).status, 200);
});

test('idle rooms expire and their viewers are told', async () => {
  const room = await newRoom();
  const sse = await listen(room.code);
  clock.t += 24 * 60 * 60 * 1000 + 1;
  app.sweep();
  assert.deepEqual(await sse.next('closed'), {});
  assert.ok(await sse.ended());
  assert.equal((await fetch(`${base}/api/room/${room.code}`)).status, 404);
  assert.equal((await reading(room, { state: 'stable', text: '1' })).status, 404);
});

test('a room with recent phone activity does not expire', async () => {
  const room = await newRoom();
  clock.t += 20 * 60 * 60 * 1000;
  await reading(room, { state: 'stable', text: '1' });
  clock.t += 20 * 60 * 60 * 1000;
  app.sweep();
  assert.equal((await fetch(`${base}/api/room/${room.code}`)).status, 200);
});

test('limits: rooms per address, total rooms, viewers per room', async () => {
  await app.server.close();
  app.server.closeAllConnections();
  await start({ roomsPerIpPerHour: 2, maxRooms: 100, maxViewers: 1 });
  const room = await newRoom();
  await newRoom();
  assert.equal((await post('/api/room', {})).status, 429);
  const a = await listen(room.code);
  assert.equal((await fetch(`${base}/api/room/${room.code}/events`)).status, 503);
  a.close();

  await app.server.close();
  app.server.closeAllConnections();
  await start({ maxRooms: 1 });
  await newRoom();
  assert.equal((await post('/api/room', {})).status, 503);
});

test('pages are served with a strict content security policy', async () => {
  for (const p of ['/', '/view', '/v/ABC234', '/recognise.js', '/style.css']) {
    const res = await fetch(base + p);
    assert.equal(res.status, 200, p);
    assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  }
  assert.equal((await fetch(base + '/../server.mjs')).status, 404);
  assert.equal((await fetch(base + '/%2e%2e/server.mjs')).status, 404);
  assert.equal((await fetch(base + '/package.json')).status, 404);
});

// --- test recordings -------------------------------------------------------

import { mkdtempSync, readdirSync as ls, readFileSync as rd, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const JPEG = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]).toString('base64');
const frame = (room, body) => post(`/api/room/${room.code}/frame`, body, { authorization: `Bearer ${room.token}` });

test('recording is off unless the server has somewhere to put it', async () => {
  const room = await newRoom();
  assert.equal(room.record, false);
  assert.equal((await frame(room, { jpeg: JPEG })).status, 404);
});

test('recorded frames are saved with their notes, only by the phone, not too fast', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-rec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  app.server.closeAllConnections();
  await new Promise((r) => app.server.close(r));
  await start({ recordDir: dir, frameGapMs: 1000 });
  const room = await newRoom();
  assert.equal(room.record, true);

  assert.equal((await post(`/api/room/${room.code}/frame`, { jpeg: JPEG })).status, 403, 'no token');
  assert.equal((await frame(room, { jpeg: 'data:image/jpeg;base64,AAAA' })).status, 400, 'not a JPEG');
  clock.t += 2000;   // any attempt counts towards the rate limit

  const res = await frame(room, { jpeg: JPEG, label: '12.345', read: { state: 'stable', text: '12.340', reason: '' }, cal: { digits: 4 } });
  assert.equal(res.status, 200);
  assert.equal((await frame(room, { jpeg: JPEG })).status, 429, 'too soon');
  clock.t += 2000;
  assert.equal((await frame(room, { jpeg: JPEG, label: '<script>' })).status, 200);
  clock.t += 2000;
  assert.equal((await frame(room, { jpeg: JPEG })).status, 200, 'no per-code limit');

  const [sub] = ls(dir);
  assert.match(sub, new RegExp(`_${room.code}$`));
  const files = ls(join(dir, sub)).sort();
  assert.equal(files.filter((f) => f.endsWith('.jpg')).length, 3);
  const notes = JSON.parse(rd(join(dir, sub, files.find((f) => f.endsWith('.json')))));
  assert.equal(notes.label, '12.345');
  assert.equal(notes.read.text, '12.340');
  const second = JSON.parse(rd(join(dir, sub, files.filter((f) => f.endsWith('.json'))[1])));
  assert.equal(second.label, '', 'odd labels are dropped');
});

test('pages point at versioned scripts, so a deploy cannot leave a phone on old code', async () => {
  const page = await (await fetch(base + '/')).text();
  const v = app.version;
  assert.match(v, /^[0-9a-f]{8}$/);
  assert.ok(page.includes(`src="/phone.js?v=${v}"`), 'script tag versioned');
  assert.ok(page.includes(`version ${v}`), 'version shown');
  const res = await fetch(`${base}/phone.js?v=${v}`);
  assert.match(res.headers.get('cache-control'), /immutable/);
  assert.ok((await res.text()).includes(`from './recognise.js?v=${v}'`), 'imports versioned');
  assert.equal((await fetch(base + '/')).headers.get('cache-control'), 'no-store');
});

// --- the shared log ----------------------------------------------------------

test('each new stable reading is logged once, and a late laptop gets the whole log', async () => {
  const room = await newRoom();
  for (const [state, text] of [['changing', '1.2'], ['stable', '1.250'], ['stable', '1.250'], ['changing', null], ['stable', '0.000'], ['stable', '1.250']]) {
    await reading(room, { state, text });
    clock.t += 100;
  }
  const s = await listen(room.code);
  const { entries } = await s.next('log');
  assert.deepEqual(entries.map((e) => e.text), ['1.250', '0.000', '1.250']);
  s.close();
});

test('anyone with the code can add, label, delete and clear; others see it live', async () => {
  const room = await newRoom();
  await reading(room, { state: 'stable', text: '2.000' });
  const s = await listen(room.code);
  await s.next('log');
  // No token; and time passes between edits (the edit rate limit refills).
  const viewerPost = (path, body) => { clock.t += 500; return post(`/api/room/${room.code}/${path}`, body); };
  assert.equal((await viewerPost('log', { text: '3.500' })).status, 200);
  let { entries } = await s.next('log');
  assert.deepEqual(entries.map((e) => [e.text, !!e.manual]), [['2.000', false], ['3.500', true]]);
  assert.equal((await viewerPost('log/label', { id: entries[0].id, label: '  ring  ' })).status, 200);
  ({ entries } = await s.next('log'));
  assert.equal(entries[0].label, 'ring');
  assert.equal((await viewerPost('log/label', { id: entries[0].id, label: 'x'.repeat(81) })).status, 400);
  assert.equal((await viewerPost('log', { text: '=cmd' })).status, 400);
  assert.equal((await viewerPost('log/delete', { id: entries[1].id })).status, 200);
  ({ entries } = await s.next('log'));
  assert.equal(entries.length, 1);
  assert.equal((await viewerPost('log/clear', {})).status, 200);
  ({ entries } = await s.next('log'));
  assert.equal(entries.length, 0);
  s.close();
});

test('codes and their logs survive a restart, and last 24 h after the last weight', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const restart = async () => {
    app.server.closeAllConnections();
    await new Promise((r) => app.server.close(r));
    const keep = clock.t;
    await start({ stateDir: dir });
    clock.t = keep;
  };
  await restart();
  const room = await newRoom();
  await reading(room, { state: 'stable', text: '5.000' });
  await new Promise((r) => setTimeout(r, 50));        // let the save land
  await restart();
  assert.equal((await fetch(`${base}/api/room/${room.code}`)).status, 200, 'still there after restart');
  const s = await listen(room.code);
  assert.deepEqual((await s.next('log')).entries.map((e) => e.text), ['5.000']);
  s.close();
  assert.equal((await reading(room, { state: 'stable', text: '6.000' })).status, 200, 'phone token still works');
  clock.t += 23 * 3600_000;
  app.sweep();
  assert.equal((await fetch(`${base}/api/room/${room.code}`)).status, 200, 'kept at 23 h');
  clock.t += 2 * 3600_000;
  app.sweep();
  assert.equal((await fetch(`${base}/api/room/${room.code}`)).status, 404, 'gone after 24 h');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(ls(dir).filter((f) => f.endsWith('.json')), [], 'file removed');
});

test('log settings: manual-only stops automatic entries; close readings merge into one row', async () => {
  const room = await newRoom();
  const viewerPost = (path, body) => { clock.t += 500; return post(`/api/room/${room.code}/${path}`, body); };
  const s = await listen(room.code);
  await s.next('log');
  assert.deepEqual(await s.next('settings'), { manualOnly: false, mergeWithin: null, steadyMs: 800 });
  const weigh = async (text) => { await reading(room, { state: 'changing', text: null }); clock.t += 100; await reading(room, { state: 'stable', text }); clock.t += 100; };

  assert.equal((await viewerPost('settings', { mergeWithin: 0.002 })).status, 200);
  assert.deepEqual(await s.next('settings'), { manualOnly: false, mergeWithin: 0.002, steadyMs: 800 });
  await weigh('1.250');
  await weigh('1.251');
  await weigh('1.252');          // within 0.002 of the last row each time: one row
  await weigh('1.260');          // a new item
  // What a laptop opening the code now would see.
  const last = async () => { const v = await listen(room.code); const { entries } = await v.next('log'); v.close(); return entries; };
  assert.deepEqual((await last()).map((e) => e.text), ['1.252', '1.260']);

  assert.equal((await viewerPost('settings', { manualOnly: true })).status, 200);
  await weigh('2.000');
  assert.equal((await viewerPost('log', { text: '2.000' })).status, 200);
  await weigh('2.001');          // manual entries are never merged into, and nothing is automatic now
  assert.deepEqual((await last()).map((e) => [e.text, !!e.manual]), [['1.252', false], ['1.260', false], ['2.000', true]]);
  assert.equal((await viewerPost('settings', { mergeWithin: -1 })).status, 400);
  assert.equal((await viewerPost('settings', { manualOnly: 'yes' })).status, 400);
  // How long counts as steady: shared, and handed to the phone with each reply.
  assert.equal((await viewerPost('settings', { steadyMs: 2500 })).status, 200);
  assert.equal((await (await reading(room, { state: 'changing', text: null })).json()).steadyMs, 2500);
  assert.equal((await viewerPost('settings', { steadyMs: 50 })).status, 400);
  s.close();
});

test('home-network mode: the laptop learns the phone address and which phones are sending', async () => {
  assert.equal((await fetch(`${base}/api/local`)).status, 404, 'not offered on a normal server');
  app.server.closeAllConnections();
  await new Promise((r) => app.server.close(r));
  await start({ localInfo: () => ({ phoneUrls: ['https://192.168.1.5:8443'] }) });
  const a = await newRoom();
  const b = await newRoom();
  clock.t += 200_000;                                  // both quiet for over 2 minutes
  await reading(b, { state: 'stable', text: '1.000' });
  const info = await (await fetch(`${base}/api/local`)).json();
  assert.deepEqual(info, { phoneUrls: ['https://192.168.1.5:8443'], phones: [b.code] });
  assert.ok(a.code);
});
