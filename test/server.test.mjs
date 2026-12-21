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
  assert.deepEqual(await ok.json(), { viewers: 0 });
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
  assert.deepEqual(await res.json(), { viewers: 1 });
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
  clock.t += 2 * 60 * 60 * 1000 + 1;
  app.sweep();
  assert.deepEqual(await sse.next('closed'), {});
  assert.ok(await sse.ended());
  assert.equal((await fetch(`${base}/api/room/${room.code}`)).status, 404);
  assert.equal((await reading(room, { state: 'stable', text: '1' })).status, 404);
});

test('a room with recent phone activity does not expire', async () => {
  const room = await newRoom();
  clock.t += 60 * 60 * 1000;
  await reading(room, { state: 'stable', text: '1' });
  clock.t += 60 * 60 * 1000 + 1;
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
