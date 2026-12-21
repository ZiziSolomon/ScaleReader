// ScaleReader relay: passes readings from a phone to a laptop.
//
// The phone POSTs small JSON readings; laptops listen with Server-Sent Events
// (SSE), a one-way server->browser stream built into every browser. No npm
// dependencies. Rooms live in memory only: nothing is written to disk, and a
// restart simply makes phones ask for a new code.

import http from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// No 0/O, 1/I/L: codes get read off a phone and typed on a laptop.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[A-HJKMNP-Z2-9]{6}$/;
const STATES = new Set(['stable', 'changing', 'unreadable']);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const DEFAULTS = {
  maxRooms: 200,
  roomTtlMs: 2 * 60 * 60 * 1000,    // dropped after 2 h without a phone message
  maxBody: 64 * 1024,               // a reading plus a small JPEG crop
  ratePerSec: 20,                   // phone messages per room
  maxViewers: 5,
  roomsPerIpPerHour: 30,
  heartbeatMs: 20000,               // SSE comment so proxies don't close idle streams
  now: () => Date.now(),
};

export function createApp(options = {}) {
  const o = { ...DEFAULTS, ...options };
  const rooms = new Map();          // code -> room
  const ipLog = new Map();          // ip -> [creation times]

  // Static files are read once at start-up, from a fixed list: request paths
  // are never joined onto the filesystem, so "../" tricks have nothing to reach.
  const files = new Map();
  const pub = path.join(HERE, 'public');
  for (const name of readdirSync(pub)) {
    const ext = path.extname(name);
    if (TYPES[ext]) files.set('/' + name, { body: readFileSync(path.join(pub, name)), type: TYPES[ext] });
  }
  files.set('/', files.get('/index.html'));
  files.set('/view', files.get('/view.html'));

  function newCode() {
    for (;;) {
      let c = '';
      for (let i = 0; i < 6; i++) c += ALPHABET[randomInt(ALPHABET.length)];
      if (!rooms.has(c)) return c;
    }
  }

  function tokenMatches(room, header) {
    const m = /^Bearer (.+)$/.exec(header || '');
    if (!m) return false;
    const a = Buffer.from(m[1]), b = Buffer.from(room.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  function send(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  function clientIp(req) {
    // Behind Caddy every request comes from 127.0.0.1; trust X-Forwarded-For
    // only then, so a direct caller can't pick their own address.
    const direct = req.socket.remoteAddress || '';
    if ((direct === '127.0.0.1' || direct === '::1' || direct === '::ffff:127.0.0.1') && req.headers['x-forwarded-for']) {
      return req.headers['x-forwarded-for'].split(',')[0].trim();
    }
    return direct;
  }

  function readJson(req, res) {
    return new Promise((resolve) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > o.maxBody) {
          send(res, 413, { error: 'Too large' });
          req.destroy();
          resolve(undefined);
        } else chunks.push(c);
      });
      req.on('end', () => {
        if (size > o.maxBody) return;
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch {
          send(res, 400, { error: 'Bad JSON' });
          resolve(undefined);
        }
      });
    });
  }

  function sse(res, event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function broadcast(room, event, data) {
    for (const v of room.viewers) sse(v, event, data);
  }

  function closeRoom(code) {
    const room = rooms.get(code);
    if (!room) return;
    for (const v of room.viewers) { sse(v, 'closed', {}); v.end(); }
    rooms.delete(code);
  }

  // --- handlers ---

  async function createRoom(req, res) {
    const body = await readJson(req, res);
    if (body === undefined) return;
    const now = o.now();
    // Resume: a phone that reloads keeps its code if it still holds the token.
    if (typeof body.code === 'string' && rooms.has(body.code) && tokenMatches(rooms.get(body.code), `Bearer ${body.token}`)) {
      const room = rooms.get(body.code);
      room.lastPhone = now;
      return send(res, 200, { code: body.code, token: room.token, viewers: room.viewers.size });
    }
    const ip = clientIp(req);
    const recent = (ipLog.get(ip) || []).filter((t) => now - t < 3600_000);
    if (recent.length >= o.roomsPerIpPerHour) return send(res, 429, { error: 'Too many new codes from here; try again later' });
    if (rooms.size >= o.maxRooms) return send(res, 503, { error: 'Server is full; try again later' });
    recent.push(now);
    ipLog.set(ip, recent);
    const code = newCode();
    const token = randomBytes(24).toString('base64url');
    rooms.set(code, { token, viewers: new Set(), last: null, crop: null, lastPhone: now, bucket: o.ratePerSec, bucketAt: now });
    send(res, 201, { code, token, viewers: 0 });
  }

  async function postReading(req, res, code) {
    const room = rooms.get(code);
    if (!room) return send(res, 404, { error: 'No such code' });
    if (!tokenMatches(room, req.headers.authorization)) return send(res, 403, { error: 'Not your room' });
    // Token bucket: refills ratePerSec per second, holds at most ratePerSec.
    const now = o.now();
    room.bucket = Math.min(o.ratePerSec, room.bucket + ((now - room.bucketAt) / 1000) * o.ratePerSec);
    room.bucketAt = now;
    if (room.bucket < 1) return send(res, 429, { error: 'Slow down' });
    room.bucket -= 1;

    const body = await readJson(req, res);
    if (body === undefined) return;
    const { state, text, crop } = body;
    if (!STATES.has(state)) return send(res, 400, { error: 'Bad state' });
    if (!(text === null || (typeof text === 'string' && /^-?[0-9.]{1,12}$/.test(text)))) return send(res, 400, { error: 'Bad text' });
    if (crop !== undefined && !(typeof crop === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(crop))) {
      return send(res, 400, { error: 'Bad crop' });
    }
    room.lastPhone = now;
    const reading = { state, text, value: text === null ? null : Number(text), at: now };
    room.last = reading;
    broadcast(room, 'reading', { ...reading, age: 0 });
    if (crop) {
      room.crop = { crop, at: now };
      broadcast(room, 'crop', { crop, age: 0 });
    }
    send(res, 200, { viewers: room.viewers.size });
  }

  function events(req, res, code) {
    const room = rooms.get(code);
    if (!room) return send(res, 404, { error: 'No such code' });
    if (room.viewers.size >= o.maxViewers) return send(res, 503, { error: 'Too many viewers' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    const now = o.now();
    // Catch the new viewer up; "age" lets it show how stale this is.
    if (room.last) sse(res, 'reading', { ...room.last, age: now - room.last.at });
    if (room.crop) sse(res, 'crop', { crop: room.crop.crop, age: now - room.crop.at });
    room.viewers.add(res);
    const beat = setInterval(() => res.write(': ping\n\n'), o.heartbeatMs);
    beat.unref?.();
    req.on('close', () => { clearInterval(beat); room.viewers.delete(res); });
  }

  async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=()');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob: mediastream:; connect-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");

    const url = new URL(req.url, 'http://local');
    const p = url.pathname;

    if (req.method === 'GET' || req.method === 'HEAD') {
      const file = files.get(p) ?? (/^\/v\/[A-Za-z0-9]{6}$/.test(p) ? files.get('/view.html') : undefined);
      if (file) {
        res.writeHead(200, { 'Content-Type': file.type, 'Cache-Control': 'no-cache' });
        return res.end(req.method === 'HEAD' ? undefined : file.body);
      }
    }
    if (p === '/api/room' && req.method === 'POST') return createRoom(req, res);

    const m = /^\/api\/room\/([^/]+)(?:\/(reading|events))?$/.exec(p);
    if (m) {
      const code = m[1].toUpperCase();
      if (!CODE_RE.test(code)) return send(res, 404, { error: 'No such code' });
      if (!m[2] && req.method === 'GET') {
        const room = rooms.get(code);
        return room ? send(res, 200, { exists: true, viewers: room.viewers.size }) : send(res, 404, { error: 'No such code' });
      }
      if (m[2] === 'reading' && req.method === 'POST') return postReading(req, res, code);
      if (m[2] === 'events' && req.method === 'GET') return events(req, res, code);
    }
    send(res, 404, { error: 'Not found' });
  }

  function sweep() {
    const now = o.now();
    for (const [code, room] of rooms) if (now - room.lastPhone > o.roomTtlMs) closeRoom(code);
    for (const [ip, times] of ipLog) {
      const recent = times.filter((t) => now - t < 3600_000);
      if (recent.length) ipLog.set(ip, recent); else ipLog.delete(ip);
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) send(res, 500, { error: 'Server error' });
      else res.end();
    });
  });
  const sweeper = setInterval(sweep, 60_000);
  sweeper.unref();
  server.on('close', () => clearInterval(sweeper));

  return { server, rooms, sweep, closeRoom };
}

// Run directly: node server.mjs  (PORT and HOST from the environment)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 8004);
  const host = process.env.HOST || '127.0.0.1';
  const { server } = createApp();
  server.listen(port, host, () => console.log(`ScaleReader on http://${host}:${port}`));
  const stop = () => {
    server.close();
    server.closeAllConnections?.();   // SSE streams would otherwise hold it open
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
